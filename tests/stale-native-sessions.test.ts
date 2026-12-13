import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { ManagedStore } from "../src/managed/store";
import { NativeConversations } from "../src/managed/native";
import type { MuseRpc } from "../src/noise";

const owner = { account: "primary-account", vm: "local-test-vm" };
const route = { id:"initial", text:"fixture", channel:"weixin" as const, account:"fixture", chat:"fixture", sender:"fixture", group:false, context:"fixture" };
const conversation = "fixtures-only";
const statePath = "/api/session/list/legacy";
const old = () => Date.now() - 3 * 60 * 60_000;

function fixture(state: DurableObjectState, call: (path: string) => Promise<unknown>, opts: {current?:boolean; last?:number} = {}) {
  const store = new ManagedStore(state.storage.sql);
  const native = new NativeConversations(store, async (op) => op({ call } as unknown as MuseRpc, owner),
    (callback) => state.storage.transactionSync(callback), vi.fn(), async () => [owner.account]);
  store.sql.exec("INSERT INTO conversations(id,generation) VALUES (?,?)", conversation, opts.current ? 0 : 1);
  store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked,muse_account,muse_vm)
    VALUES ('legacy',?,0,?,10,1,?,?,?)`, conversation, JSON.stringify(route), opts.last ?? old(), owner.account, owner.vm);
  return { store, native };
}

it("checks authoritative completion after a history failure and keeps an old generation eligible for recovery", async () => {
  await runInDurableObject(env.MOBILE.getByName("history-stale-terminal-proof"), async (_instance,state) => {
    let historyAvailable = false;
    const call = vi.fn(async (path: string) => {
      if (path === statePath) return { status: "completed" };
      if (!historyAvailable) throw new Error("fixture_history_offline");
      return { has_more: false, chat_events:[{seq:11,event_name:"message.assistant",message_id:"safe-fixture-reply",
        payload:{status:"completed",display_text:"fixture response"}}] };
    });
    const {native,store}=fixture(state,call);
    const before=native.session("legacy")!;
    await expect(native.collect(before)).rejects.toThrow("fixture_history_offline");
    const now=Date.now();
    expect(native.deferStaleHistory(before,now)).toBe(true);
    await native.refreshActivity(before);
    expect(native.session("legacy")).toMatchObject({awaiting:0,history_retry_at:now+30_000,cursor:10});
    expect(native.needsHistoryCheck()).toBe(false);
    expect(native.nextHistoryRetry()).toBe(now+30_000);
    expect(native.sessions().map(row=>row.session)).toEqual(["legacy"]);
    expect(store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(0);
    store.sql.exec("UPDATE native_sessions SET history_retry_at=? WHERE session='legacy'",Date.now()-1);
    historyAvailable=true;
    expect(native.needsHistoryCheck()).toBe(true);
    const recovered=native.session("legacy")!;
    expect(await native.collect(recovered)).toBe(true);
    expect(native.session("legacy")).toMatchObject({awaiting:0,history_retry_at:0,history_failures:0,cursor:11});
    expect(store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(1);
  });
});

it("does not put a recent or unresolved input on the stale recovery cadence", async () => {
  await runInDurableObject(env.MOBILE.getByName("history-stale-recent-guard"), async (_instance,state) => {
    const {native,store}=fixture(state,async()=>({status:"completed"}),{current:true});
    const before=native.session("legacy")!;
    store.sql.exec(`INSERT INTO tasks(message_id,route,conversation,generation,text,state,session,created_at)
      VALUES ('input',?,?,0,'synthetic','submitted','legacy',?)`, before.route,conversation,Date.now());
    expect(native.deferStaleHistory(before)).toBe(false);
    store.sql.exec("UPDATE tasks SET created_at=?,state='unknown' WHERE message_id='input'",old());
    expect(native.deferStaleHistory(before)).toBe(false);
    expect(native.session("legacy")).toMatchObject({awaiting:1,history_retry_at:0,cursor:10});
  });
});

it("cannot let an earlier status check clear a newer turn or an unknown live status", async () => {
  await runInDurableObject(env.MOBILE.getByName("history-stale-transition-guard"), async (_instance,state) => {
    let complete!: (v:unknown)=> void;
    let signal!: ()=>void;
    const requested=new Promise<void>(r=>{signal=r});
    const pending=new Promise(r=>{complete=r});
    const {native,store}=fixture(state,async()=>{signal();return pending;});
    const original=native.session("legacy")!;
    const check=native.refreshActivity(original);
    await requested;
    store.sql.exec("UPDATE native_sessions SET route=? WHERE session='legacy'", JSON.stringify({...route,id:"new-turn"}));
    complete({status:"completed"});
    await check;
    expect(native.deferStaleHistory(original)).toBe(false);
    expect(native.session("legacy")?.awaiting).toBe(1);
  });
});

it("a pinned history and status 404 park old recovery without inventing completion or dropping its cursor", async () => {
  await runInDurableObject(env.MOBILE.getByName("history-stale-dual-404"), async (_instance,state) => {
    const {native,store}=fixture(state,async()=>{throw new Error("rpc_http_404");});
    const before=native.session("legacy")!;
    await expect(native.collect(before)).rejects.toThrow("rpc_http_404");
    expect(native.deferStaleHistory(before)).toBe(true);
    expect(await native.refreshActivity(before,true)).toBe(false);
    expect(native.session("legacy")).toMatchObject({awaiting:1,cursor:10});
    expect(native.session("legacy")?.history_retry_at).toBeGreaterThan(Date.now()+29*60_000);
    expect(store.sql.exec("SELECT runner FROM native_runner_snapshot").one().runner).toBe("missing");
    expect(native.turns.active()).toBe(0);
    expect(store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(0);
  });
});
