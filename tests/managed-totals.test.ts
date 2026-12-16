import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { initializeManagedTotals, managedTotals } from "../src/managed/totals";
import { ADMIN_EDITOR_HEADER } from "../src/managed/bots";

it("backfills legacy rows once and maintains bounded reads across mutations, duplicates and rollbacks", async () => {
  await runInDurableObject(env.MOBILE.getByName("totals-backfill"), async (_instance, state) => {
    const { sql } = state.storage;
    for (const table of ["tasks", "outbound"]) {
      for (const event of ["insert", "delete", "update"]) sql.exec(`DROP TRIGGER IF EXISTS ${table}_total_${event}`);
    }
    sql.exec("DROP TABLE IF EXISTS managed_totals");
    sql.exec(`WITH RECURSIVE series(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM series WHERE i<2000)
      INSERT INTO tasks(message_id,route,conversation,generation,text,state,created_at)
      SELECT 'id-'||i,'{}','c',1,'test','queued',1 FROM series`);
    sql.exec("INSERT INTO outbound(task_id,route,text) SELECT id,route,text FROM tasks");
    initializeManagedTotals(state.storage);
    sql.exec("INSERT OR IGNORE INTO outbound(task_id,route,text) VALUES (1,'{}','duplicate')");
    sql.exec("UPDATE tasks SET state='submitted' WHERE id<=10");
    sql.exec("UPDATE tasks SET state='submitted' WHERE id<=10");
    sql.exec("UPDATE outbound SET state='delivered' WHERE task_id=10");
    sql.exec("DELETE FROM outbound WHERE task_id=1");
    expect(() => state.storage.transactionSync(() => {
      sql.exec("DELETE FROM tasks WHERE id=10");
      throw new Error("rollback");
    })).toThrow("rollback");
    initializeManagedTotals(state.storage);
    for (const table of ["tasks", "outbound"] as const) {
      const cursor = managedTotals(sql, table);
      const data = cursor.toArray();
      expect(data).toEqual(sql.exec(`SELECT state,COUNT(*) count FROM ${table} GROUP BY state ORDER BY state`).toArray());
      expect(cursor.rowsRead).toBeLessThanOrEqual(3);
    }
  });
});

it("only exempts settled submissions with the matching receipt and session from reset checks", async () => {
  await runInDurableObject(env.MOBILE.getByName("totals-reset"), async (instance, state) => {
    const { sql } = state.storage;
    sql.exec(`INSERT INTO tasks(id,message_id,route,conversation,generation,text,state,session,created_at)
      VALUES(1,'test','{}','c',1,'test','submitted','s',0)`);
    const status = async (editor = false) => (await instance.fetch(new Request("https://local/admin/managed/status", {
      headers: editor ? { [ADMIN_EDITOR_HEADER]: "1" } : {},
    }))).json<{ reset_safety?: { unsettled_submitted: number }; tasks: unknown[] }>();
    expect((await status()).reset_safety?.unsettled_submitted).toBe(1);
    sql.exec("INSERT INTO native_turns VALUES (1,'s','dev','received',0,1,'msg',NULL)");
    expect((await status()).reset_safety?.unsettled_submitted).toBe(1);
    sql.exec("UPDATE native_turns SET phase='settled', terminal_at=10");
    expect((await status()).reset_safety?.unsettled_submitted).toBe(0);
    sql.exec("UPDATE native_turns SET session='other'");
    expect((await status()).reset_safety?.unsettled_submitted).toBe(1);
    expect((await status(true)).tasks).toEqual([{ state: "submitted", count: 1 }]);
    expect(await status(true)).not.toHaveProperty("reset_safety");
  });
});
