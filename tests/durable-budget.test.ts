import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { initializeApprovalTotals } from "../src/approval-totals";
import worker from "../src/index";
import { BOT_SCOPE_HEADER } from "../src/managed/bots";

it("backfills historical approvals once and keeps exact totals with one SQL row read per poll", async () => {
  await runInDurableObject(env.MOBILE.getByName("test-approval-totals-cost"), async (_do, state) => {
    const sql = state.storage.sql;
    sql.exec("CREATE TABLE approval_decisions(id INTEGER PRIMARY KEY,state TEXT NOT NULL)");
    sql.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<2000)
      INSERT INTO approval_decisions SELECT i, 'rpc_accepted' FROM n`);
    sql.exec("INSERT INTO approval_decisions VALUES (2001,'decision_unknown')");
    const before = sql.exec<{n:number}>("SELECT count(*) n FROM approval_decisions WHERE state='rpc_accepted'");
    expect(before.one().n).toBe(2000);
    expect(before.rowsRead).toBe(2001);
    initializeApprovalTotals(state.storage);
    const after = sql.exec<{count:number}>("SELECT count FROM approval_totals WHERE state='rpc_accepted'");
    expect(after.one().count).toBe(2000);
    expect(after.rowsRead).toBe(1);
    sql.exec("INSERT OR IGNORE INTO approval_decisions VALUES (2001,'decision_unknown')");
    sql.exec("UPDATE approval_decisions SET state='rpc_accepted' WHERE id=2001");
    sql.exec("UPDATE approval_decisions SET state='rpc_accepted' WHERE id=2001");
    sql.exec("DELETE FROM approval_decisions WHERE id=2000");
    initializeApprovalTotals(state.storage);
    expect(sql.exec("SELECT state,count FROM approval_totals WHERE count>0").toArray()).toEqual([{state:"rpc_accepted",count:2000}]);
    sql.exec("DELETE FROM approval_decisions");
    expect(sql.exec("SELECT state,count FROM approval_totals WHERE count>0").toArray()).toEqual([]);
  });
});

it("keeps an earlier wake-up instead of postponing it or writing another alarm", async () => {
  await runInDurableObject(env.MOBILE.getByName("test-preserve-earlier-alarm"), async (instance, state) => {
    const runtime = instance as unknown as { active(): boolean; run(): Promise<void> };
    const shouldBeActive = vi.spyOn(runtime, "active").mockReturnValue(true);
    try {
      const deadline = Date.now() + 5000;
      await state.storage.setAlarm(deadline);
      await runtime.run();
      expect(await state.storage.getAlarm()).toBe(deadline);
    } finally { shouldBeActive.mockRestore(); }
  });
});

it("uses one DO call for each authorized bot admin request and supplies only the canonical scope", async () => {
  const slot = "weixin-00000000-0000-0000-0000-000000000189";
  const key = "local-test-key-for-performance";
  const stub = {
    fetch: vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe("/admin/managed/status");
      expect(request.headers.get(BOT_SCOPE_HEADER)).toBe(slot);
      return Response.json({ ok: true });
    }),
  };
  const bindings = { ...env, MUSE_ADMIN_KEY: key, MOBILE: { getByName: (name: string) => {
    expect(name).toBe(slot);
    return stub;
  } } } as unknown as Env;
  const response = await worker.fetch(new Request("https://worker.test/admin/managed/bots/" + slot + "/status", {
    headers: { Authorization: "Bearer " + key, [BOT_SCOPE_HEADER]: "legacy-placeholder" },
  }), bindings);
  expect(response.status).toBe(200);
  expect(stub.fetch).toHaveBeenCalledTimes(1);
});

it("bundles only masked editor state into the protected Admin status refresh", async () => {
  const key = "local-test-key-for-performance";
  const config = { ...env, MUSE_ADMIN_KEY: key };
  const host = "https://worker.test";
  const auth = { Authorization: "Bearer " + key };
  const stub = env.MOBILE.getByName("budget-editor-info");
  const secret = "synthetic-wecom-secret";
  await stub.fetch(new Request(host + "/admin/managed/wecom", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ account: "test-bot", secret, allowedSenders: ["test-owner"], enabled: false }),
  }));
  const request = new Request(host + "/admin/managed/status", { headers: { ...auth, "X-Muse-Admin-Editor": "1" } });
  const { handleRequest } = await import("../src/index");
  const response = await handleRequest(request, config, (r) => stub.fetch(r));
  expect(response.status).toBe(200);
  const body = await response.json<{editor_configs:{wecom:{account:string;hasSecret:boolean}}}>();
  expect(body.editor_configs.wecom).toMatchObject({ account: "test-bot", hasSecret: true });
  expect(JSON.stringify(body)).not.toContain(secret);
  const anonymous = await handleRequest(new Request(host + "/admin/managed/status", { headers: { "X-Muse-Admin-Editor": "1" } }), config, (r) => stub.fetch(r));
  expect(anonymous.status).toBe(401);
  const without = await handleRequest(new Request(host + "/admin/managed/status", { headers: auth }), config, (r) => stub.fetch(r));
  expect(await without.json()).not.toHaveProperty("editor_configs");
});
