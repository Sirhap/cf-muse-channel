import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";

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
      expect(body).toEqual({ ok: true, configured: true, last_verified_at: expect.any(Number) });
      expect(fetcher).toHaveBeenCalledExactlyOnceWith("https://api.muse.ai/fetch_vms", expect.objectContaining({
        redirect: "manual", headers: expect.objectContaining({ Authorization: "Bearer synthetic-device-access" }),
      }));
      expect(JSON.parse(saved() ?? "null")).toMatchObject({ deviceId: "homelink-abcdef", refreshToken: fixture.pairing.refresh_token });
      const before = saved();
      expect(await (await call(request("/admin/gadget", undefined, account))).json()).toEqual(body);
      expect(await (await call(request("/admin/gadget"))).json()).toEqual({ ok: true, configured: false, last_verified_at: null });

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
});
