import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { APPROVAL_EVENTS_HEADER } from "../src/approval-policy";
import { handleRequest } from "../src/index";
import { MuseCredentials } from "../src/credentials";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";
import { ManagedChannels } from "../src/managed/runtime";
import { MuseRpc } from "../src/noise";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function upstreamNoiseResponse() {
  const [client, upstream] = Object.values(new WebSocketPair());
  upstream.accept();
  return new Response(null, { status: 101, webSocket: client });
}

it("advertises approval streaming only for the selected primary account on the managed connection", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-event-account"), async (_instance, state) => {
    const fetchSecondary = vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (path !== "/ws" && path !== MANAGED_MUSE_SOCKET) {
        return Response.json({ configured: true, needs_login: false, ok: true });
      }
      const response = upstreamNoiseResponse();
      if (path === MANAGED_MUSE_SOCKET) response.headers.set(MUSE_VM_HEADER, "secondary-vm");
      return response;
    });
    const credentials = new MuseCredentials(state, {
      ...env,
      AUTO_APPROVAL_ENABLED: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true",
      MANAGED_CHANNELS_ENABLED: "true",
      CREDENTIALS: { getByName: () => ({ fetch: fetchSecondary }) },
    } as unknown as Env);
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const path = new URL(input).pathname;
      if (path === "/api/auth/check") return Response.json({ access_token: "test-token" });
      if (path === "/api/hatch/token") return Response.json({ token: "test-hatch-token" });
      if (path === "/v1/noise") return upstreamNoiseResponse();
      throw new Error("unexpected request " + path);
    }));
    async function upgrade(host: string) {
      const response = await credentials.fetch(new Request(`https://${host}/ws`, {
        headers: { Upgrade: "websocket", [APPROVAL_EVENTS_HEADER]: "1" },
      }));
      expect(response.status).toBe(101);
      response.webSocket!.accept();
      response.webSocket!.close();
      return response.headers.get(APPROVAL_EVENTS_HEADER);
    }

    expect(await upgrade("internal")).toBe("1");
    expect(await upgrade("public.example")).toBeNull();
    state.storage.sql.exec("UPDATE muse_accounts SET is_default=0 WHERE id='primary-account'");
    state.storage.sql.exec(
      "INSERT INTO muse_accounts (id,label,is_default,enabled,created_at) VALUES ('secondary','Secondary',1,1,?)", Date.now(),
    );
    expect(await upgrade("internal")).toBeNull();
    expect(fetchSecondary.mock.calls.some(([request]) => new URL(request.url).pathname === "/ws")).toBe(true);

    const managedUpgrade = (host: string, account?: string) => credentials.fetch(new Request("https://" + host + MANAGED_MUSE_SOCKET, {
      headers: { Upgrade: "websocket", ...(account ? { [MUSE_ACCOUNT_HEADER]: account } : {}) },
    }));
    const pooled = await managedUpgrade("internal");
    expect(pooled.status).toBe(101);
    expect(pooled.headers.get(MUSE_ACCOUNT_HEADER)).toBe("secondary");
    expect(pooled.headers.get(MUSE_VM_HEADER)).toBe("secondary-vm");
    pooled.webSocket!.accept();
    pooled.webSocket!.close();
    const pinned = await managedUpgrade("internal", PRIMARY_ACCOUNT_ID);
    expect(pinned.status).toBe(101);
    expect(pinned.headers.get(MUSE_ACCOUNT_HEADER)).toBe(PRIMARY_ACCOUNT_ID);
    expect(pinned.headers.get(MUSE_VM_HEADER)).toBeTruthy();
    pinned.webSocket!.accept();
    pinned.webSocket!.close();
    expect((await managedUpgrade("public.example")).status).toBe(404);
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=0 WHERE id='secondary'");
    expect((await managedUpgrade("internal", "secondary")).status).toBe(409);
  });
});

it("watches approvals on the warm socket, deduplicates snapshots and loses readiness on disconnect", async () => {
  await runInDurableObject(env.MOBILE.getByName("approval-event-socket"), async (_instance, state) => {
    const stream = Promise.withResolvers<void>();
    let receive: (event: unknown) => void = () => { throw new Error("subscription was not started"); };
    const subscribe = vi.fn((_path, _body, onEvent) => {
      receive = onEvent;
      return stream.promise;
    });
    const checkApprovalEvent = vi.fn(async () => {});
    const fetch = vi.fn(async (request: Request) => {
      expect(request.headers.get(APPROVAL_EVENTS_HEADER)).toBe("1");
      const response = upstreamNoiseResponse();
      response.headers.set(APPROVAL_EVENTS_HEADER, "1");
      response.headers.set(MUSE_ACCOUNT_HEADER, PRIMARY_ACCOUNT_ID);
      response.headers.set(MUSE_VM_HEADER, "fixture-vm");
      return response;
    });
    const connect = vi.spyOn(MuseRpc, "connect").mockResolvedValue({ subscribe, alive: true } as unknown as MuseRpc);
    const runtime = new ManagedChannels(state, {
      ...env,
      CREDENTIALS: { getByName: () => ({ fetch, checkApprovalEvent }) },
    } as unknown as Env);
    const warm = runtime as unknown as { rpc: (operation: (client: MuseRpc) => Promise<void>) => Promise<void> };
    const snapshot = (ids: string[]) => ({
      event: "approvals.snapshot",
      payload: { pending_approvals: ids.map((approval_id) => ({ approval_id })) },
    });

    await warm.rpc(async () => {});
    expect(connect).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledWith("/chat/subscribe", {}, expect.any(Function), 0);
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
    receive(snapshot([]));
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(true);
    expect(checkApprovalEvent).not.toHaveBeenCalled();
    receive(snapshot(["one", "two"]));
    receive(snapshot(["two", "one"]));
    expect(checkApprovalEvent).toHaveBeenCalledOnce();
    receive(snapshot(["two", "three"]));
    expect(checkApprovalEvent).toHaveBeenCalledTimes(2);
    receive({ event: "approvals.snapshot", payload: { pending_approvals: [{}] } });
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
    receive(snapshot([]));
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(true);

    stream.resolve();
    await vi.waitFor(() => expect(runtime.primaryApprovalSubscriptionReady()).toBe(false));
  });
});

it("event wakeups use the approval audit, with bounded reconciliation and fallback for the primary account", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-event-poll"), async (_instance, state) => {
    const fetchSecondary = vi.fn(async () => Response.json({
      ok: true, pending: 0, approved: 0, held: 0, unknown: 0, accepted_total: 0,
    }));
    const ready = vi.fn(async () => true);
    const credentials = new MuseCredentials(state, {
      ...env,
      MANAGED_CHANNELS_ENABLED: "true",
      AUTO_APPROVAL_ENABLED: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true",
      AUTO_APPROVAL_POLICY_JSON: JSON.stringify({
        rules: [{ host: "approved.example", port: 443, scheme: "https", methods: ["GET"] }],
      }),
      CREDENTIALS: { getByName: () => ({ fetch: fetchSecondary }) },
      MOBILE: {
        getByName: () => ({
          primaryApprovalSubscriptionReady: ready,
          fetch: async () => Response.json({ ok: true }),
        }),
      },
    } as unknown as Env);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES ('secondary','Secondary',1,?)", Date.now());
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => {
      const path = new URL(request).pathname;
      if (path === "/api/auth/check") return Response.json({ access_token: "test-token" });
      if (path === "/api/hatch/token") return Response.json({ token: "test-hatch-token" });
      if (path === "/v1/noise") return upstreamNoiseResponse();
      throw new Error("unexpected request " + path);
    }));
    const call = vi.fn(async (path: string) => {
      if (path === "/approvals") return { pending_approvals: [{ approval_id: "allowed" }, { approval_id: "held" }] };
      if (path.endsWith("/decide")) return { ok: true };
      const id = path.split("/").pop();
      return {
        approval_id: id, status: "pending", method: "GET", scheme: "https", port: 443,
        host: id === "allowed" ? "approved.example" : "held.example",
        request_expires_at_ms: Date.now() + 60_000,
      };
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      return { call, close: () => socket.close() } as unknown as MuseRpc;
    });

    await credentials.checkApprovalEvent();
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toEqual([["/approvals/allowed/decide", 1, "POST", { decision: "allow_once" }]]);
    const checks = () => call.mock.calls.filter(([path]) => path === "/approvals").length;
    expect(checks()).toBe(1);
    expect(await credentials.poll("durable_object_alarm")).toMatchObject({ accounts_polled: 1, primary_via_events: true, total_accepted: 1 });
    expect(checks()).toBe(1);
    expect(fetchSecondary).toHaveBeenCalledOnce();

    ready.mockResolvedValueOnce(false);
    expect(await credentials.poll("durable_object_alarm")).toMatchObject({ accounts_polled: 2 });
    expect(checks()).toBe(2);
    state.storage.sql.exec("UPDATE service_events SET value=? WHERE kind='primary_approval_checked'", JSON.stringify(Date.now() - 310_000));
    expect(await credentials.poll("durable_object_alarm")).toMatchObject({ accounts_polled: 2 });
    expect(checks()).toBe(3);
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toHaveLength(1);
  });
});

it("continues a partial snapshot on the next alarm and verifies the private session on the connected VM", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-backlog"), async (_instance, state) => {
    const ownsPrivateApproval = vi.fn(async () => true);
    const credentials = new MuseCredentials(state, {
      ...env,
      MANAGED_CHANNELS_ENABLED: "true",
      AUTO_APPROVAL_ENABLED: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true",
      AUTO_APPROVAL_POLICY_JSON: '{"rules":[]}',
      MOBILE: { getByName: () => ({
        primaryApprovalSubscriptionReady: async () => true,
        ownsPrivateApproval,
        fetch: async () => Response.json({ ok: true }),
      }) },
    } as unknown as Env);
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => new URL(request).pathname === "/v1/noise"
      ? upstreamNoiseResponse() : Response.json({ access_token: "test-token", token: "test-hatch" })));
    const pending = Array.from({ length: 11 }, (_, i) => ({ approval_id: "req-" + i }));
    const call = vi.fn(async (path: string) => {
      if (path === "/approvals") return { pending };
      if (path.endsWith("/decide")) return { ok: true };
      return {
        approval_id: path.split("/").pop(), status: "pending", method: "POST", scheme: "https", port: 443,
        host: "private.example", request_expires_at_ms: Date.now() + 60_000,
        runtime_request_trace: path.endsWith("/req-10") ? { thread_id: "managed-session", device_id: "cf-managed-test" } : undefined,
      };
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      return { call, close: () => socket.close() } as unknown as MuseRpc;
    });
    await credentials.checkApprovalEvent();
    expect(ownsPrivateApproval).not.toHaveBeenCalled();
    expect(await credentials.poll("durable_object_alarm")).toMatchObject({ approved: 1 });
    expect(ownsPrivateApproval).toHaveBeenCalledWith("managed-session", { account: PRIMARY_ACCOUNT_ID, vm: "vm-test" }, "cf-managed-test");
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toEqual([
      ["/approvals/req-10/decide", 1, "POST", { decision: "allow_once" }],
    ]);
  });
});

it("allows all live network targets once without managed channels or matching rules", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-all"), async (_instance, state) => {
    const bindings = {
      ...env,
      MANAGED_CHANNELS_ENABLED: "false",
      AUTO_APPROVAL_ENABLED: "true",
      AUTO_APPROVAL_ALLOW_ALL: "true",
      AUTO_APPROVAL_POLICY_JSON: '{"rules":[]}',
      MUSE_ADMIN_KEY: "approval-mode-test-key",
    } as Env;
    const credentials = new MuseCredentials(state, bindings);
    const url = "https://admin.example/admin/approvals/mode";
    const settings = (mode?: string, origin = "https://admin.example") => handleRequest(new Request(url, {
      method: mode ? "POST" : "GET", headers: { Authorization: "Bearer " + bindings.MUSE_ADMIN_KEY, Origin: origin,
        ...(mode && { "X-Muse-Approval-Mode": mode }) },
    }), bindings, request => credentials.fetch(request));
    expect((await handleRequest(new Request(url), bindings, request => credentials.fetch(request))).status).toBe(401);
    expect((await settings("allow_always", "https://other.example")).status).toBe(403);
    expect((await settings("invalid")).status).toBe(400);
    expect(await (await settings()).json()).toMatchObject({ mode: "allow_once", enabled: true, all: true });
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => new URL(request).pathname === "/v1/noise"
      ? upstreamNoiseResponse() : Response.json({ access_token: "test-token", token: "test-hatch" })));
    const rows = [
      { approval_id: "http", scheme: "http", method: "DELETE", port: 80 },
      { approval_id: "tcp", scheme: "tcp", port: 8080, host: "192.0.2.1" },
      { approval_id: "expired", request_expires_at_ms: 0 },
      { approval_id: "closed", status: "denied" },
      { approval_id: "invalid", port: 0 },
      { approval_id: "mismatch" },
    ];
    const call = vi.fn(async (path: string) => {
      if (path === "/approvals") return { pending: rows };
      if (path === "/approvals/persistent/decide") return { approval_id: "persistent", status: "approved", decision: "allow_always" };
      if (path.endsWith("/decide")) return { ok: true };
      const row = rows.find(item => path.endsWith("/" + item.approval_id));
      return { host: "other.example", port: 443, status: "pending", request_expires_at_ms: Date.now() + 60000,
        ...row, ...(row?.approval_id === "mismatch" ? { approval_id: "other" } : {}) };
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      return { call, close: () => socket.close() } as unknown as MuseRpc;
    });
    expect(await credentials.poll("manual")).toMatchObject({ approved: 2, held: 4 });
    expect((await settings("allow_always")).ok).toBe(true);
    expect(new MuseCredentials(state, bindings).automaticApprovalMode()).toBe("allow_always");
    rows.push({ approval_id: "persistent" });
    expect(await credentials.poll("durable_object_alarm")).toMatchObject({ approved: 1 });
    expect((await settings("allow_once")).ok).toBe(true);
    rows.push({ approval_id: "once-again" });
    expect(await credentials.poll("manual")).toMatchObject({ approved: 1 });
    expect(await credentials.poll("manual")).toMatchObject({ approved: 0 });
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toEqual([
      ["/approvals/http/decide", 1, "POST", { decision: "allow_once" }],
      ["/approvals/tcp/decide", 1, "POST", { decision: "allow_once" }],
      ["/approvals/persistent/decide", 1, "POST", { decision: "allow_always" }],
      ["/approvals/once-again/decide", 1, "POST", { decision: "allow_once" }],
    ]);
  });
});

// Replay the observed Sentinel snapshots. Only the real-service check can establish
// whether a new HTTP request matches a previously stored Muse grant.
it("keeps permanent approvals silent across empty snapshots, stale events and a reset to once", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-permanent-replay"), async (_, state) => {
    const push = vi.fn(async () => Response.json({ ok: true }));
    const bindings = {
      ...env, AUTO_APPROVAL_ENABLED: "true", AUTO_APPROVAL_ALLOW_ALL: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true", MANAGED_CHANNELS_ENABLED: "true",
      MOBILE: { getByName: () => ({ fetch: push }) },
    } as unknown as Env;
    let credentials = new MuseCredentials(state, bindings);
    const setMode = async (mode: string) => {
      const response = await credentials.fetch(new Request("https://internal/admin/approvals/mode", {
        method: "POST", headers: { "X-Muse-Approval-Mode": mode },
      }));
      expect(await response.json()).toMatchObject({ mode, all: true, enabled: true });
    };
    vi.stubGlobal("fetch", vi.fn(async (request: string | URL) => new URL(request).pathname === "/v1/noise"
      ? upstreamNoiseResponse() : Response.json({ access_token: "fixture", token: "fixture" })));
    const request = (approval_id: string, host = "repeat.example") => ({
      approval_id, host, scheme: "https", port: 443, method: "POST",
      status: "pending", request_expires_at_ms: Date.now() + 60_000,
    });
    const first = request("grant");
    let pending = [first];
    const decisions: unknown[] = [];
    const call = async (path: string, _service: number, method: string, body: unknown) => {
      if (path === "/approvals") return { pending_approvals: pending };
      const item = pending.find(row => path.split("/")[2] === row.approval_id);
      if (!item) throw new Error("unexpected approval lookup");
      if (!path.endsWith("/decide")) return { approval: item };
      decisions.push([item.approval_id, method, body]);
      return { approval: { ...item, status: "approved", decision: item === first ? "allow_always" : "allow_once" } };
    };
    vi.spyOn(MuseRpc, "connect").mockImplementation(async socket => {
      socket.accept();
      return { call, close: () => socket.close() } as unknown as MuseRpc;
    });

    await setMode("allow_always");
    await credentials.checkApprovalEvent();
    expect(decisions).toEqual([["grant", "POST", { decision: "allow_always" }]]);
    pending = [];
    expect(await credentials.poll("manual")).toMatchObject({ pending: 0, approved: 0, accepted_total: 1 });
    await setMode("allow_once");
    credentials = new MuseCredentials(state, bindings);
    expect(credentials.automaticApprovalMode()).toBe("allow_once");
    expect(await credentials.poll("manual")).toMatchObject({ pending: 0, approved: 0, accepted_total: 1 });

    // After restart a stale ID cannot be submitted again. A genuinely new ID
    // must still be processed, even when its host matches the earlier grant.
    pending = [first, request("other", "control.example"), request("new-id")];
    await credentials.checkApprovalEvent();
    expect(decisions).toEqual([
      ["grant", "POST", { decision: "allow_always" }],
      ["other", "POST", { decision: "allow_once" }],
      ["new-id", "POST", { decision: "allow_once" }],
    ]);
    expect(state.storage.sql.exec("SELECT id FROM permanent_approvals").toArray()).toEqual([{ id: "grant" }]);
    expect(push).not.toHaveBeenCalled();
  });
});
