import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import { PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function post(action: string, id: string, extra = {}) {
  return new Request("https://internal/admin/accounts", {
    method: "POST", body: JSON.stringify({ action, id, label: id, ...extra }),
  });
}

function fixture() {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: URL | string, init: RequestInit) => {
    const path = new URL(input).pathname;
    const cookie = new Headers(init.headers).get("Cookie");
    calls.push(path);
    if (path === "/api/session") return Response.json({ vm_id: cookie === "session=A" ? "vm-one" : "vm-two" });
    if (path === "/api/auth/check") {
      return Response.json({ access_token: "fixture" });
    }
    if (path === "/api/hatch/token") {
      if (cookie === "session=B" && JSON.parse(String(init.body)).vmName !== "vm-two") return new Response(null, { status: 403 });
      return Response.json({ token: "fixture" });
    }
    if (path === "/v1/noise" || path === "/api/hatch/vm/wake") return new Response(null, { status: 503 });
    throw new Error("unexpected fixture request");
  });
  return { calls };
}

it("keeps failed cleanup disabled and retryable across coordinator restarts", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("failed-delete-test"), async (_, state) => {
    const id = "failed-delete-secondary";
    const stub = vi.fn(async () => Response.json({ ok: false }, { status: 503 }));
    const config = { ...env, CREDENTIALS: { getByName: () => ({ fetch: stub }) } } as unknown as Env;
    const credentials = new MuseCredentials(state, config);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,created_at) VALUES (?,?,1)", id, id);
    expect((await credentials.fetch(post("delete", id))).status).toBe(503);
    const restarted = new MuseCredentials(state, config);
    expect(restarted.managedAccountIds()).not.toContain(id);
    expect((await restarted.fetch(post("create", id))).status).toBe(409);
    stub.mockResolvedValueOnce(Response.json({ ok: true })); // An old object cannot prove it drained the rotation.
    expect((await restarted.fetch(post("delete", id))).status).toBe(503);
    stub.mockResolvedValueOnce(Response.json({ ok: true, generation: 0 }));
    expect((await restarted.fetch(post("delete", id))).status).toBe(200);
  });
});

it("discovers the new candidate's VM even when the slot has cached an old one", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("replace-cookie-cache-test"), async (_, state) => {
    const credentials = new MuseCredentials(state, { ...env, MUSE_VM_ID: "" });
    const { calls } = fixture();
    for (const [value, vm] of [["A", "vm-one"], ["B", "vm-two"]]) {
      const response = await credentials.fetch(new Request("https://internal/admin/cookie", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookie: "session=" + value }),
      }));
      expect(await response.json()).toMatchObject({ ok: true, vm_id: vm });
    }
    expect(calls.filter((path) => path === "/api/session")).toHaveLength(2);
  });
});

it("selects lazily and tolerates a failed preferred account without querying dashboards", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("lazy-pool-test"), async (_, state) => {
    const secondary = vi.fn(async (_request: Request) => { throw new Error("offline"); });
    const credentials = new MuseCredentials(state, {
      ...env, CREDENTIALS: { getByName: () => ({ fetch: secondary }) },
    } as unknown as Env);
    credentials.managedAccountIds();
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,created_at) VALUES ('backup','Backup',1)");
    const dispatch = vi.spyOn(credentials as unknown as { dispatchAccount(id: string): Promise<Response> }, "dispatchAccount")
      .mockImplementation(async (id) => Response.json({ id }));
    const selected = async () => (await credentials.fetch(new Request("https://internal/ws"))).json();
    expect(await selected()).toEqual({ id: PRIMARY_ACCOUNT_ID });
    expect(secondary).not.toHaveBeenCalled();
    state.storage.sql.exec("UPDATE muse_accounts SET is_default=(id='backup')");
    expect(await selected()).toEqual({ id: PRIMARY_ACCOUNT_ID });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(secondary).toHaveBeenCalledOnce();
    expect(new URL(secondary.mock.calls[0][0].url).pathname).toBe("/credentials/status");
  });
});

it("preserves Cron audit when both manual renewal paths run", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("manual-cron-test"), async (credentials) => {
    fixture();
    const status = async () => (await credentials.fetch(new Request("https://internal/renewal/scheduled-status"))).json();
    const manual = () => credentials.fetch(new Request("https://internal/admin/renew", { method: "POST" }));
    expect(await (await manual()).json()).toMatchObject({ renewal: { last_event: { source: "manual_admin" } } });
    expect(await status()).toMatchObject({ last_event: null });
    await credentials.scheduledRenewal(123, "54 20 * * *");
    const actualCron = await status();
    expect(actualCron).toMatchObject({ last_event: { scheduled_time: 123, source: "cloudflare_scheduled" } });
    await credentials.fetch(post("renew_all", PRIMARY_ACCOUNT_ID));
    await manual();
    expect(await status()).toEqual(actualCron);
  });
});

it.each([409, 502])("only retries definitively unqueued Cookie alerts after backoff (HTTP %i)", async (code) => {
  await runInDurableObject(env.CREDENTIALS.getByName("alert-backoff-" + code), async (_, state) => {
    const messages: unknown[] = [];
    const push = async (r: Request) => {
      messages.push(await r.json());
      if (messages.length > 1) return Response.json({ ok: true });
      return Response.json(code === 409 ? { error: "no_push_channel_available" } : { delivery_state: "unknown" }, { status: code });
    };
    const credentials = new MuseCredentials(state, { ...env, MANAGED_CHANNELS_ENABLED: "true",
      MOBILE: { getByName: () => ({ fetch: push }) } } as unknown as Env);
    vi.stubGlobal("fetch", async () => new Response(null, { status: 401 }));
    const check = () => credentials.scheduledRenewal(Date.now(), "54 20 * * *");
    await check();
    await check();
    expect(messages).toHaveLength(1);
    state.storage.sql.exec("UPDATE alert_retries SET due=0");
    await check();
    await check();
    expect(messages).toHaveLength(code === 409 ? 2 : 1);
    if (code === 409) expect(messages[1]).toEqual(messages[0]);
  });
});

it("does not publish an account slot when a legacy child cannot confirm the new generation", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("mixed-version-account"), async (_, state) => {
    const fetch = vi.fn(async () => Response.json({ ok: true }));
    const credentials = new MuseCredentials(state, {
      ...env, CREDENTIALS: { getByName: () => ({ fetch }) },
    } as unknown as Env);
    const result = await credentials.fetch(post("create", "reused", { cookie: "session=A" }));
    expect(result.status).toBe(503);
    expect(fetch).toHaveBeenCalledOnce();
    expect(state.storage.sql.exec("SELECT id FROM muse_accounts WHERE id='reused'").toArray()).toHaveLength(0);
  });
});

it("rejects a delayed mutation addressed to a deleted account generation", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("generation-test"), async (account) => {
    const call = (path: string, generation: number) => account.fetch(new Request("https://internal/admin/" + path, {
      method: "POST", headers: {
        "X-Muse-Internal-Isolated": "1", "X-Muse-Internal-Account": "secondary",
        "X-Muse-Internal-Generation": String(generation),
      },
    }));
    expect((await call("internal-init", 1)).status).toBe(200);
    expect((await call("internal-wipe", 1)).status).toBe(200);
    expect((await call("internal-init", 2)).status).toBe(200);
    expect((await call("internal-wipe", 1)).status).toBe(409);
    expect((await call("cookie", 1)).status).toBe(409);
    expect((await call("current-cookie", 2)).status).toBe(404);
  });
});
