import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { NativeConversations } from "../src/managed/native";
import type { MuseRpc } from "../src/noise";
import { ManagedStore } from "../src/managed/store";

function measure(sql: SqlStorage) {
  const queries: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const measured = { exec(query: string, ...args: SqlStorageValue[]) {
    const cursor = sql.exec(query, ...args);
    queries.push(cursor);
    return cursor;
  } } as SqlStorage;
  return { queries, measured };
}

it("does not scan settled sessions or recently finished turns on idle alarms", async () => {
  await runInDurableObject(env.MOBILE.getByName("idle-rows"), async (_, state) => {
    const sql = state.storage.sql;
    const now = Date.now();
    sql.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<1000)
      INSERT INTO conversations(id,generation,session) SELECT 'chat-'||i,1,'current-'||i FROM ids`);
    sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked)
      SELECT session,id,1,'{}',1,0,? FROM conversations`, now);
    sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked)
      SELECT 'old-'||id,id,0,'{}',1,0,? FROM conversations`, now - 3600000);
    sql.exec(`INSERT INTO native_turns(session,device_id,phase,input_at) SELECT session,'dev','settled',? FROM conversations`, now);
    const { queries, measured } = measure(sql);
    const native = new NativeConversations(new ManagedStore(measured), vi.fn(), op => state.storage.transactionSync(op), vi.fn(), async () => []);
    queries.length = 0;
    expect(native.needsHistoryCheck()).toBe(false);
    expect(native.dueSessions(now)).toHaveLength(0);
    expect(native.nextIdleCheck(now)).toBe(now + 300000);
    expect(native.nextIdleCheck(now, true)).toBe(now + 300000);
    const reads = () => queries.reduce((sum, q) => sum + q.rowsRead, 0);
    expect(reads()).toBeLessThan(40);
    expect(queries.every(q => q.rowsWritten === 0)).toBe(true);

    // All 1,000 current sessions become due together. Short batches must not
    // fetch all 1,000 routes or sweep generations that have already switched.
    const seen = new Set<string>();
    for (let i = 0; i < 125; i++) {
      queries.length = 0;
      const batch = native.dueSessions(now + 300000);
      expect(batch).toHaveLength(8);
      expect(reads()).toBeLessThan(80);
      for (const row of batch) {
        expect(row.session).toMatch(/^current-/);
        seen.add(row.session);
      }
    }
    expect(seen.size).toBe(1000);
  });
});

it("backfills existing generations once and keeps outstanding work eligible after /new", async () => {
  await runInDurableObject(env.MOBILE.getByName("idle-upgrade"), async (_, state) => {
    const sql = state.storage.sql;
    const store = new ManagedStore(sql);
    const create = () => new NativeConversations(store, vi.fn(), op => state.storage.transactionSync(op), vi.fn(), async () => []);
    const now = Date.now();
    // Simulate a database from before the idle scheduling index existed.
    sql.exec("DROP TRIGGER IF EXISTS native_session_retire");
    sql.exec("DROP TRIGGER IF EXISTS native_session_late_insert");
    sql.exec("DROP INDEX IF EXISTS native_scan_due");
    sql.exec("ALTER TABLE native_sessions DROP COLUMN retired");
    const task = store.ingest({ id: "switch", channel: "weixin", account: "bot", sender: "a",
      group: false, chat: "a", context: "fixture", text: "/new" })!;
    const insert = (id: string, generation: number) => sql.exec(`
      INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked)
      VALUES (?,?,?,?,22,0,?)`, id, task.conversation, generation, task.route, now - 400000);
    insert("old", 0);
    sql.exec("UPDATE conversations SET generation=1");
    insert("current", 1);
    const native = create();
    expect(native.dueSessions(now).map(row => row.session)).toEqual(["current"]);
    expect(() => state.storage.transactionSync(() => {
      store.command(task);
      expect(native.nextIdleCheck(now)).toBeNull();
      throw new Error("undo");
    })).toThrow("undo");
    expect(native.nextIdleCheck(now)).toBe(now);
    store.command(task);
    sql.exec("UPDATE conversations SET generation=generation+1");
    insert("late", 2);
    const restarted = create();
    expect(restarted.nextIdleCheck(now)).toBeNull();
    expect(restarted.dueSessions(now)).toHaveLength(0);
    sql.exec("UPDATE native_sessions SET history_more=1 WHERE session='old'");
    sql.exec("INSERT INTO native_pending_assistant VALUES ('current','reply',1,0)");
    sql.exec("UPDATE native_sessions SET history_retry_at=? WHERE session='late'", now + 1000);
    expect(restarted.dueSessions(now).map(row => row.session).sort()).toEqual(["current","old"]);
    expect(restarted.dueSessions(now + 1000).map(row => row.session).sort()).toEqual(["current","late","old"]);
    expect(restarted.session("old")?.cursor).toBe(22);
  });
});

it("checks only unresolved inputs on an empty history page, regardless of chat length", async () => {
  await runInDurableObject(env.MOBILE.getByName("quiet-receipts"), async (_, state) => {
    const sql = state.storage.sql;
    const now = Date.now();
    sql.exec("INSERT INTO conversations VALUES ('c',0,'s')");
    sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked,muse_account,muse_vm)
      VALUES('s','c',0,'{}',1000,0,?,'account','vm')`, now - 300000);
    sql.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<1000)
      INSERT INTO tasks(message_id,route,conversation,generation,text,state,session,created_at)
      SELECT 'm'||i,'{}','c',0,'done','submitted','s',? FROM ids`, now);
    sql.exec(`INSERT INTO native_turns(task_id,session,device_id,phase,input_at,receipt_seq)
      SELECT id,session,'dev-'||id,'settled',created_at,id FROM tasks`);
    const { queries, measured } = measure(sql);
    const rpc = { call: vi.fn(async () => ({ chat_events: [], has_more: false })) };
    const native = new NativeConversations(new ManagedStore(measured),
      op => op(rpc as unknown as MuseRpc, { account: "account", vm: "vm" }),
      op => state.storage.transactionSync(op), vi.fn(), async () => []);
    queries.length = 0;
    await native.collect(native.session("s")!);
    expect(rpc.call).toHaveBeenCalledOnce();
    expect(queries.reduce((sum, q) => sum + q.rowsRead, 0)).toBeLessThan(40);
    expect(queries.reduce((sum, q) => sum + q.rowsWritten, 0)).toBeLessThanOrEqual(2);
    sql.exec("UPDATE tasks SET state='unknown',baseline=999 WHERE id=1000");
    sql.exec("UPDATE native_turns SET phase='unverified',receipt_seq=NULL WHERE task_id=1000");
    expect(native.turns.candidateInputs("s", false).map(row => row.id)).toEqual([1000]);
  });
});
