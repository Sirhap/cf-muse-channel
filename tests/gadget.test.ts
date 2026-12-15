import { MuseRpc } from "../src/noise";
import { createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { handleRequest } from "../src/index";

const origin = "https://gadget-admin.test";
const adminKey = "synthetic-gadget-admin-key";
const bindings = { ...env, MUSE_ADMIN_KEY: adminKey };
const fixture = {
  pairing: {
    access_token: "synthetic-device-access",
    refresh_token: "synthetic-device-refresh",
    token_type: "device",
    api_url_v2: "https://api.muse.ai",
    noise_host: "hatch.metaaivm.com",
  },
  identity: { mac: "02:00:00:ab:cd:ef" },
  sdk_token: "mgst_" + "A".repeat(43),
};

function request(path: string, input?: unknown, headers: HeadersInit = {}) {
  return new Request(origin + path, {
    method: input === undefined ? "GET" : "POST",
    headers: { Authorization: `Bearer ${adminKey}`, Origin: origin, "Content-Type": "application/json", ...headers },
    body: input === undefined ? undefined : JSON.stringify(input),
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("Worker Gadget credential import", () => {
  it("requires administrator authorization and a same-origin write", async () => {
    const dispatch = vi.fn(async (_request: Request) => Response.json({ ok: true }));
    expect((await handleRequest(new Request(origin + "/admin/gadget"), bindings, dispatch)).status).toBe(401);
    const unauthorized = request("/admin/gadget", fixture, { Authorization: `Bearer ${env.DEMO_KEY}` });
    expect((await handleRequest(unauthorized, bindings, dispatch)).status).toBe(401);
    expect((await handleRequest(request("/admin/gadget", fixture, { Origin: "https://elsewhere.test" }), bindings, dispatch)).status).toBe(403);
    expect(dispatch).not.toHaveBeenCalled();
    const forwarded = request("/admin/gadget", fixture, { "X-Muse-Internal-Isolated": "1" });
    expect((await handleRequest(forwarded, bindings, dispatch)).status).toBe(200);
    expect(dispatch.mock.calls[0][0].headers.has("X-Muse-Internal-Isolated")).toBe(false);
  });

  it("verifies only the access token, preserves the previous row on failure and isolates accounts", async () => {
    const stub = env.CREDENTIALS.getByName("gadget-admin-import-test");
    await runInDurableObject(stub, async (instance, state) => {
      const account = { "X-Muse-Account": "gadget-fixture-account" };
      const dispatch = (forwarded: Request) => instance.fetch(forwarded);
      const call = (input: Request) => handleRequest(input, bindings, dispatch);
      const saved = () => state.storage.sql.exec<{ value: string }>("SELECT value FROM gadget_credentials WHERE account_id=?", account["X-Muse-Account"]).toArray()[0]?.value;
      state.storage.sql.exec("INSERT INTO muse_accounts (id, label, enabled, created_at) VALUES (?,?,0,?)", account["X-Muse-Account"], "Gadget fixture", 1);
      const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ vm_list: [{ vm_id: "fixture-vm" }] }));
      vi.stubGlobal("fetch", fetcher);
      const untrusted = { ...fixture, pairing: { ...fixture.pairing, api_url_v2: "https://untrusted.test" } };
      expect((await call(request("/admin/gadget", untrusted, account))).status).toBe(400);
      expect((await call(request("/admin/gadget", { ...fixture, padding: "x".repeat(33_000) }, account))).status).toBe(413);
      expect(fetcher).not.toHaveBeenCalled();

      const success = await call(request("/admin/gadget", fixture, account));
      expect(success.status).toBe(200);
      const body = await success.json();
      expect(body).toEqual({ ok: true, configured: true, last_verified_at: expect.any(Number),
        next_refresh_at: expect.any(Number), last_refreshed_at: null, refresh_error: null });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith("https://api.muse.ai/fetch_vms", expect.objectContaining({
        redirect: "manual", headers: expect.objectContaining({ Authorization: "Bearer synthetic-device-access" }),
      }));
      expect(JSON.parse(saved() ?? "null")).toMatchObject({ deviceId: "homelink-abcdef", refreshToken: fixture.pairing.refresh_token });
      const before = saved();
      expect(await (await call(request("/admin/gadget", undefined, account))).json()).toEqual(body);
      expect(await (await call(request("/admin/gadget"))).json()).toEqual({ ok: true, configured: false, last_verified_at: null,
        next_refresh_at: null, last_refreshed_at: null, refresh_error: null });
      const duplicate = await call(request("/admin/gadget", fixture));
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ error: "duplicate_gadget_device" });

      fetcher.mockResolvedValueOnce(Response.json({ upstream: "synthetic-private-response" }, { status: 401 }));
      const invalid = await call(request("/admin/gadget", { ...fixture, pairing: { ...fixture.pairing, access_token: "expired" } }, account));
      expect(invalid.status).toBe(502);
      expect(await invalid.json()).toEqual({ ok: false, error: "gadget_token_rejected", upstream_status: 401 });
      expect(saved()).toBe(before);
      state.storage.sql.exec("DELETE FROM muse_accounts WHERE id=?", account["X-Muse-Account"]);
      expect(saved()).toBeUndefined();
      expect((await call(request("/admin/gadget", undefined, account))).status).toBe(404);
    });
  });

  it("rotates the pair once, retries temporary failures, and pauses on a rejected refresh token", async () => {
    const stub = env.CREDENTIALS.getByName("gadget-auto-refresh-test");
    await runInDurableObject(stub, async (instance, state) => {
      const sql = state.storage.sql;
      const due = () => sql.exec("UPDATE gadget_credentials SET next_refresh_at=0");
      const status = async () => (await instance.fetch(request("/admin/gadget"))).json();
      const saved = () => sql.exec<{ value: string }>("SELECT value FROM gadget_credentials").one().value;
      const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ vm_list: [{ vm_id: "fixture" }] }));
      vi.stubGlobal("fetch", fetcher);
      const input = { ...fixture, pairing: { ...fixture.pairing, refresh_token: "hatch_refresh:synthetic-original" } };
      expect((await instance.fetch(request("/admin/gadget", input))).status).toBe(200);
      await instance.renewDueGadgets();
      expect(fetcher).toHaveBeenCalledTimes(1);

      // Existing rows have no scheduled timestamp. They enter renewal on the next tick.
      sql.exec("UPDATE gadget_credentials SET next_refresh_at=NULL");
      let release!: (response: Response) => void;
      let started!: () => void;
      const upstreamStarted = new Promise<void>((resolve) => { started = resolve; });
      fetcher.mockImplementationOnce(() => { started(); return new Promise((resolve) => { release = resolve; }); });
      const pending = instance.renewDueGadgets();
      await upstreamStarted;
      const secondTick = instance.renewDueGadgets();
      const busy = await instance.fetch(request("/admin/gadget", fixture));
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({ error: "gadget_credentials_busy" });
      release(Response.json({ payload: { access_token: "rotated-access", refresh_token: "rotated-refresh" } }));
      await Promise.all([pending, secondTick]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(fetcher).toHaveBeenLastCalledWith("https://api.muse.ai/device_token/refresh", expect.objectContaining({
        method: "POST", redirect: "manual", headers: expect.objectContaining({ Authorization: "Bearer hatch_refresh:synthetic-original" }),
        body: JSON.stringify({ device_id: "homelink-abcdef", sdk_token: fixture.sdk_token }),
      }));
      const rotated = saved();
      expect(JSON.parse(rotated)).toMatchObject({ accessToken: "rotated-access", refreshToken: "rotated-refresh" });
      const refreshed = await status();
      expect(refreshed.next_refresh_at - refreshed.last_refreshed_at).toBe(2 * 60 * 60_000);
      expect(JSON.stringify(refreshed)).not.toContain("rotated-");

      const staleImport = await instance.fetch(request("/admin/gadget", input));
      expect(staleImport.status).toBe(409);
      expect(await staleImport.json()).toEqual({ error: "gadget_already_managed" });
      expect(saved()).toBe(rotated);

      due();
      fetcher.mockResolvedValueOnce(Response.json({ access_token: "incomplete-response" }));
      await instance.renewDueGadgets();
      expect(await status()).toMatchObject({ refresh_error: "invalid_refresh_response", next_refresh_at: expect.any(Number) });
      expect(saved()).toBe(rotated);
      await instance.renewDueGadgets();
      expect(fetcher).toHaveBeenCalledTimes(4);

      due();
      fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
      await instance.renewDueGadgets();
      expect(await status()).toMatchObject({ refresh_error: "gadget_api_unavailable", next_refresh_at: expect.any(Number) });
      expect(saved()).toBe(rotated);

      due();
      fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
      await instance.renewDueGadgets();
      expect(await status()).toMatchObject({ refresh_error: "refresh_token_rejected", next_refresh_at: null });
      expect(saved()).toBe(rotated);
      await instance.renewDueGadgets();
      expect(fetcher).toHaveBeenCalledTimes(6);
      expect((await instance.fetch(request("/admin/gadget", fixture))).status).toBe(200);
      expect(await status()).toMatchObject({ refresh_error: null, next_refresh_at: expect.any(Number) });
    });
  });

  it("runs Gadget renewal from the scheduled Worker entry point with approvals disabled", async () => {
    const stub = env.CREDENTIALS.getByName("primary-account");
    const upstream = vi.fn(async (input: string) => input.endsWith("/fetch_vms")
      ? Response.json({ vm_list: [{ vm_id: "cron-fixture" }] })
      : Response.json({ access_token: "cron-next-access", refresh_token: "cron-next-refresh" }));
    vi.stubGlobal("fetch", upstream);
    await runInDurableObject(stub, async (instance, state) => {
      expect((await instance.fetch(request("/admin/gadget", fixture))).status).toBe(200);
      state.storage.sql.exec("UPDATE gadget_credentials SET next_refresh_at=0 WHERE account_id='primary-account'");
    });
    await worker.scheduled(createScheduledController({ cron: "*/5 * * * *" }), bindings);
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([
      "https://api.muse.ai/fetch_vms", "https://api.muse.ai/device_token/refresh",
    ]);
    expect(await (await stub.fetch(request("/admin/gadget"))).json()).toMatchObject({ last_refreshed_at: expect.any(Number) });
  });
});

it("probes only the selected Gadget, checks the subscription response and closes without rotating", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("gadget-independent-probe"), async (instance, state) => {
    const account = { "X-Muse-Account": "primary-account" };
    const call = (headers: HeadersInit) => handleRequest(request("/admin/gadget/probe", {}, headers), bindings, req => instance.fetch(req));
    expect((await call({ ...account, Authorization: "Bearer invalid" })).status).toBe(401);
    expect((await call({ ...account, Origin: "https://other.test" })).status).toBe(403);
    expect((await call({})).status).toBe(404);
    expect(await (await call(account)).json()).toEqual({ ok: false, stage: "credentials" });
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (headers.has("Cookie")) throw new Error("unexpected cookie");
      if (url.pathname === "/fetch_vms" && headers.get("Authorization") === "Bearer synthetic-device-access") {
        return Response.json({ vm_list: [{ vm_id: "test-vm", vm_auth_token: "test-gateway" }] });
      }
      if (url.pathname === "/v1/noise" && headers.get("Authorization") === "Bearer test-gateway") {
        const [client, server] = Object.values(new WebSocketPair());
        server.accept();
        return new Response(null, { status: 101, webSocket: client });
      }
      throw new Error("unexpected endpoint");
    });
    vi.stubGlobal("fetch", fetcher);
    expect((await instance.fetch(request("/admin/gadget", fixture, account))).ok).toBe(true);
    const snapshot = () => state.storage.sql.exec("SELECT * FROM gadget_credentials").toArray();
    const before = snapshot();
    const close = vi.fn();
    const probeSubscription = vi.fn().mockResolvedValueOnce(200).mockResolvedValueOnce(403).mockRejectedValueOnce(new Error("private"));
    const connect = vi.spyOn(MuseRpc, "connect").mockImplementation(async socket => {
      socket.accept();
      return { probeSubscription, close: () => { close(); socket.close(); } } as unknown as MuseRpc;
    });
    try {
      expect(await (await call(account)).json()).toEqual({ ok: true, stage: "subscription", status: 200 });
      expect(await (await call(account)).json()).toEqual({ ok: false, stage: "subscription", status: 403 });
      expect(await (await call(account)).json()).toEqual({ ok: false, stage: "subscription" });
      fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
      expect(await (await call(account)).json()).toEqual({ ok: false, stage: "discovery", error: "access_rejected" });
      expect(close).toHaveBeenCalledTimes(3);
      expect(fetcher).toHaveBeenCalledTimes(8);
      expect(snapshot()).toEqual(before);
    } finally { connect.mockRestore(); }
  });
});
