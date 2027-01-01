import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import { APPROVAL_AFTER_HEADER, APPROVAL_LIMIT_HEADER } from "../src/approval-policy";
import { handleRequest } from "../src/index";
import { PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";
import { validConfig, wecomMessage, weixinMessages, type Incoming } from "../src/managed/protocol";
import { ManagedChannels } from "../src/managed/runtime";
import { MuseRpc } from "../src/noise";

const adminOrigin = "https://admin.example";
const adminKey = "fixture-manual-admin-key";
const targetId = "request:gold";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lets an authenticated same-origin administrator approve the displayed port-80 request with automatic approval off", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("manual-approval-admin"), async (_instance, state) => {
    const detail = {
      approval_id: targetId, host: "api.gold-api.com", port: 80, method: "CONNECT", scheme: "connect",
      status: "pending", request_expires_at_ms: Date.now() + 60_000, private_field: "hidden upstream data",
    };
    const expires = { ...detail, approval_id: "expired", request_expires_at_ms: Date.now() - 1 };
    let pending = [{ approval_id: targetId }, expires];
    const finish = Promise.withResolvers<void>();
    const call = vi.fn(async (path: string) => {
      if (path === "/approvals") return { pending_approvals: pending };
      if (path === "/approvals/permanent") return { ...detail, approval_id: "permanent" };
      if (path === "/approvals/expired") return expires;
      if (path === "/approvals/missing") throw new Error("rpc_http_404");
      if (path === "/approvals/" + encodeURIComponent(targetId)) return { approval: detail };
      if (path === "/approvals/permanent/decide") return { approval_id: "permanent", status: "approved", decision: "allow_always" };
      if (path.endsWith("/decide")) {
        expect(state.storage.sql.exec<{ state: string }>("SELECT state FROM approval_decisions WHERE id=?", decodeURIComponent(path.split("/")[2])).one().state).toBe("decision_unknown");
        await finish.promise;
        return { ok: true };
      }
      throw new Error("unexpected path " + path);
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      return { call, close: () => socket.close() } as unknown as MuseRpc;
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/auth/check") return Response.json({ access_token: "fixture-token" });
      if (path === "/api/hatch/token") return Response.json({ token: "fixture-hatch" });
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      return new Response(null, { status: 101, webSocket: client });
    }));
    const bindings = { ...env, AUTO_APPROVAL_ENABLED: "false", MUSE_ADMIN_KEY: adminKey } as Env;
    const credentials = new MuseCredentials(state, bindings);
    const dispatch = (request: Request) => credentials.fetch(request);
    const listPath = "/admin/approvals/pending";
    const allowPath = `/admin/approvals/${targetId}/allow`;
    const post = (path: string, origin = adminOrigin) => new Request(adminOrigin + path, {
      method: "POST", headers: { Authorization: "Bearer " + adminKey, Origin: origin, "X-Muse-Account": PRIMARY_ACCOUNT_ID },
    });
    const respond = (request: Request) => handleRequest(request, bindings, dispatch);

    expect((await respond(new Request(adminOrigin + listPath))).status).toBe(401);
    expect((await respond(post(allowPath, "https://other.example"))).status).toBe(403);
    expect(call).not.toHaveBeenCalled();
    const listed = await respond(new Request(adminOrigin + listPath, { headers: { Authorization: "Bearer " + adminKey } }));
    expect(await listed.json()).toEqual({ approvals: [{ id: targetId, host: detail.host, port: 80, method: "CONNECT", scheme: "connect",
      expiresAt: detail.request_expires_at_ms, decision: null }], partial: false, next_cursor: null });
    for (const id of ["expired", "missing"]) {
      const result = await respond(post(`/admin/approvals/${id}/allow`));
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ state: "not_pending" });
    }
    const first = respond(post(allowPath));
    await vi.waitFor(() => expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toHaveLength(1));
    const duplicate = await respond(post(allowPath));
    expect(duplicate.status).toBe(409);
    expect(await (await respond(post(allowPath + "-always"))).json()).toEqual({
      state: "different_mode", mode: "allow_once", outcome: "decision_unknown",
    });
    expect(await duplicate.json()).toEqual({ state: "decision_unknown" });
    finish.resolve();
    expect(await (await first).json()).toEqual({ state: "rpc_accepted" });
    expect(await (await respond(post(allowPath))).json()).toEqual({ state: "rpc_accepted" });
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toEqual([
      ["/approvals/request%3Agold/decide", 1, "POST", { decision: "allow_once" }],
    ]);

    expect(await (await respond(post(allowPath + "-always"))).json()).toEqual({ state: "different_mode", mode: "allow_once", outcome: "rpc_accepted" });
    const always = "/admin/approvals/permanent/allow-always";
    expect((await respond(post(always, "https://other.example"))).status).toBe(403);
    expect((await respond(post(always))).status).toBe(200);
    expect((await respond(post(always))).status).toBe(200);
    expect(call.mock.calls.filter(([path]) => path === "/approvals/permanent/decide")).toEqual([
      ["/approvals/permanent/decide", 1, "POST", { decision: "allow_always" }],
    ]);
    pending = Array.from({ length: 24 }, (_, index) => ({ ...detail, approval_id: `pending-${String(index + 1).padStart(2, "0")}` }));
    const page = async (cursor?: string) => (await respond(new Request(adminOrigin + listPath, { headers: {
      Authorization: "Bearer " + adminKey, ...(cursor ? { [APPROVAL_AFTER_HEADER]: cursor } : {}),
    } }))).json<{ approvals: { id: string }[]; next_cursor: string | null }>();
    const firstPage = await page();
    expect(firstPage.approvals).toHaveLength(20);
    expect(firstPage.next_cursor).toBe("pending-20");
    pending = pending.slice(10);
    const secondPage = await page(firstPage.next_cursor!);
    expect(secondPage.approvals.map(({ id }) => id)).toEqual(["pending-21", "pending-22", "pending-23", "pending-24"]);
    expect(secondPage.next_cursor).toBeNull();
  });
});

it("routes manual decisions for a secondary account directly to its own credential store", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("manual-approval-coordinator"), async (_instance, state) => {
    const forward = vi.fn(async (request: Request) => {
      expect(new URL(request.url).pathname).toBe(`/admin/approvals/${targetId}/allow`);
      expect(request.headers.get("X-Muse-Internal-Isolated")).toBe("1");
      return Response.json({ state: "rpc_accepted" });
    });
    const getByName = vi.fn(() => ({ fetch: forward }));
    const credentials = new MuseCredentials(state, { ...env, CREDENTIALS: { getByName } } as unknown as Env);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,created_at) VALUES ('backup','副账号',?)", Date.now());
    const decide = (account: string) => credentials.fetch(new Request(`https://internal/admin/approvals/${targetId}/allow`, {
      method: "POST", headers: { "X-Muse-Account": account },
    }));
    expect((await decide("missing")).status).toBe(404);
    expect(await (await decide("backup")).json()).toEqual({ state: "rpc_accepted" });
    expect(getByName.mock.calls).toEqual([["backup"]]);
  });
});

it("approves through the correct account's Gadget when Cookie cannot connect", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID), async (_instance, state) => {
    const backup = "approvals-gadget-backup";
    const vm = env.MUSE_VM_ID ?? "primary-gadget-vm";
    const pending = { approval_id: targetId, host: "gadget.example", port: 443, scheme: "https", method: "GET",
      status: "pending", request_expires_at_ms: Date.now() + 60_000 };
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES (?,?,1,?)", PRIMARY_ACCOUNT_ID, "主账号", 0);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES (?,?,1,?)", backup, "备用账号", 1);
    for (const account of [PRIMARY_ACCOUNT_ID, backup]) {
      state.storage.sql.exec("INSERT INTO gadget_credentials (account_id,value,verified_at) VALUES (?,?,?)", account,
        JSON.stringify({ accessToken: account, refreshToken: "unused", deviceId: account, sdkToken: "unused" }), Date.now());
    }
    const decisions: string[] = [];
    let currentVm = "";
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = new URL(String(input));
      const authorization = new Headers(options?.headers).get("Authorization");
      if (url.pathname === "/api/auth/check") return new Response(null, { status: 401 });
      if (url.pathname === "/fetch_vms") {
        expect([`Bearer ${PRIMARY_ACCOUNT_ID}`, `Bearer ${backup}`]).toContain(authorization);
        const selected = authorization === `Bearer ${backup}` ? "backup-gadget-vm" : vm;
        return Response.json({ vm_list: [{ vm_id: selected, vm_auth_token: "edge-" + selected }] });
      }
      if (url.pathname === "/v1/noise") {
        currentVm = url.searchParams.get("vm_id")!;
        expect(authorization).toBe("Bearer edge-" + currentVm);
        const [client, peer] = Object.values(new WebSocketPair());
        peer.accept();
        return new Response(null, { status: 101, webSocket: client });
      }
      throw new Error("unexpected upstream " + url.pathname);
    }));
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      const owner = currentVm;
      socket.accept();
      return { close: () => socket.close(), call: async (path: string) => {
        if (path === "/approvals") return { pending: [pending] };
        if (path.endsWith("/decide")) { decisions.push(owner); return { ok: true }; }
        return pending;
      } } as unknown as MuseRpc;
    });
    const credentials = new MuseCredentials(state, { ...env, AUTO_APPROVAL_ENABLED: "true", MANAGED_CHANNELS_ENABLED: "true",
      AUTO_APPROVAL_POLICY_JSON: JSON.stringify({ rules: [{ host: "gadget.example", port: 443, scheme: "https", methods: ["GET"] }] }) } as Env);
    const approvalRoute = (path: string, account: string, method = "GET") => credentials.fetch(new Request(`https://internal/admin/approvals/${path}`, {
      method, headers: { "X-Muse-Account": account },
    }));
    const polled = await approvalRoute("poll", PRIMARY_ACCOUNT_ID, "POST");
    expect(await polled.json()).toMatchObject({ poll_result: { approved: 1 } });
    const list = await approvalRoute("pending", backup);
    expect(await list.json()).toMatchObject({ approvals: [{ id: targetId, decision: null }] });
    const decide = () => approvalRoute(`${targetId}/allow`, backup, "POST");
    expect(await (await decide()).json()).toEqual({ state: "rpc_accepted" });
    expect(await (await decide()).json()).toEqual({ state: "rpc_accepted" });
    expect(decisions).toEqual([vm, "backup-gadget-vm"]);
  });
});

it("only dispatches typed approvals from designated private-chat operators", async () => {
  await runInDurableObject(env.MOBILE.getByName("manual-approval-channel"), async (_instance, state) => {
    const config = validConfig({ enabled: true, account: "fixture-bot", secret: "fixture-secret",
      allowedSenders: ["operator", "regular"], approvalSenders: ["operator"] });
    expect(() => validConfig({ ...config, approvalSenders: ["outsider"] })).toThrow("invalid_channel_configuration");
    for (const channel of ["weixin", "wecom"]) {
      state.storage.sql.exec("INSERT INTO config VALUES (?,?)", channel, JSON.stringify(config));
    }
    const fetch = vi.fn(async (request: Request) => {
      if (request.method === "GET") {
        return Response.json({ approvals: [{ id: targetId, host: "api.gold-api.com", port: 80, method: "CONNECT", scheme: "connect", decision: null }],
          next_cursor: request.headers.has(APPROVAL_AFTER_HEADER) ? null : "last-on-first-page" });
      }
      return Response.json({ state: "rpc_accepted" });
    });
    const runtime = new ManagedChannels(state, { ...env, CREDENTIALS: { getByName: () => ({ fetch }) } } as unknown as Env);
    const local = runtime as unknown as {
      ingest(message: Incoming): void; pump(): Promise<void>; deliver(): Promise<void>;
    };
    vi.spyOn(local, "deliver").mockResolvedValue(undefined);
    const command = "/approve backup " + targetId;
    const wx = (id: string, from: string, text: string, voice = false) => weixinMessages({ msgs: [{
      message_id: id, from_user_id: from, item_list: [voice ? { type: 3, voice_item: { text } } : { type: 1, text_item: { text } }],
    }] }, config)[0];
    const wc = (id: string, group: boolean) => wecomMessage({ cmd: "aibot_msg_callback", body: {
      msgid: id, from: { userid: "operator" }, chatid: group ? "group" : "operator", chattype: group ? "group" : "single",
      msgtype: "text", text: { content: command },
    } }, config)!;
    for (const route of [wx("regular", "regular", command), wx("voice", "operator", command, true), wc("group", true),
      wx("list", "operator", "/approvals"), wx("page-two", "operator", `/approvals ${PRIMARY_ACCOUNT_ID} last-on-first-page`),
      wc("allow", false), wc("allow", false)]) local.ingest(route);
    await local.pump();
    expect(fetch.mock.calls.map(([request]) => [request.method, new URL(request.url).pathname, request.headers.get("X-Muse-Account"),
      request.headers.get(APPROVAL_AFTER_HEADER), request.headers.get(APPROVAL_LIMIT_HEADER)])).toEqual([
      ["GET", "/admin/approvals/pending", PRIMARY_ACCOUNT_ID, null, "5"],
      ["GET", "/admin/approvals/pending", PRIMARY_ACCOUNT_ID, "last-on-first-page", "5"],
      ["POST", `/admin/approvals/${targetId}/allow`, "backup", null, null],
    ]);
    const outputs = state.storage.sql.exec<{ state: string; result: string }>("SELECT state,result FROM tasks ORDER BY id").toArray();
    expect(outputs.map((row) => row.state)).toEqual(["failed", "failed", "failed", "succeeded", "succeeded", "succeeded"]);
    expect(outputs[3].result).toContain(`/approve ${PRIMARY_ACCOUNT_ID} ${targetId}`);
    expect(outputs[3].result).toContain(`/approvals ${PRIMARY_ACCOUNT_ID} last-on-first-page`);
    expect(outputs[5].result).toContain("Muse 已接受");
    expect(outputs[5].result).toContain(targetId.slice(0, 8));
    expect(outputs[5].result).toContain("仅本条请求有效");
    for (const outcome of ["rpc_accepted", "decision_unknown"]) {
      fetch.mockResolvedValueOnce(Response.json({ state: "different_mode", mode: "allow_always", outcome }, {status: 409}));
      local.ingest(wx(outcome, "operator", command));
      await local.pump();
      const row = state.storage.sql.exec<{result: string; state: string}>("SELECT result,state FROM tasks ORDER BY id DESC LIMIT 1").one();
      expect(row.result).toContain("永久放行");
      expect(row.result).toContain(outcome === "rpc_accepted" ? "已接受" : "待确认");
      expect(row.state).toBe(outcome === "rpc_accepted" ? "succeeded" : "failed");
    }
  });
});
