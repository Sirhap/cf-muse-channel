import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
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
    const finish = Promise.withResolvers<void>();
    const call = vi.fn(async (path: string) => {
      if (path === "/approvals") return { pending_approvals: [{ approval_id: targetId }, expires] };
      if (path === "/approvals/expired") return expires;
      if (path === "/approvals/missing") throw new Error("rpc_http_404");
      if (path === "/approvals/" + encodeURIComponent(targetId)) return { approval: detail };
      if (path.endsWith("/decide")) {
        expect(state.storage.sql.exec<{ state: string }>("SELECT state FROM approval_decisions WHERE id=?", targetId).one().state).toBe("decision_unknown");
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
      expiresAt: detail.request_expires_at_ms, decision: null }], partial: false });
    for (const id of ["expired", "missing"]) {
      const result = await respond(post(`/admin/approvals/${id}/allow`));
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ state: "not_pending" });
    }
    const first = respond(post(allowPath));
    await vi.waitFor(() => expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toHaveLength(1));
    const duplicate = await respond(post(allowPath));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ state: "decision_unknown" });
    finish.resolve();
    expect(await (await first).json()).toEqual({ state: "rpc_accepted" });
    expect(await (await respond(post(allowPath))).json()).toEqual({ state: "rpc_accepted" });
    expect(call.mock.calls.filter(([path]) => path.endsWith("/decide"))).toEqual([
      ["/approvals/request%3Agold/decide", 1, "POST", { decision: "allow_once" }],
    ]);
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
        return Response.json({ approvals: [{ id: targetId, host: "api.gold-api.com", port: 80, method: "CONNECT", scheme: "connect", decision: null }] });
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
      wx("list", "operator", "/approvals"), wc("allow", false), wc("allow", false)]) local.ingest(route);
    await local.pump();
    expect(fetch.mock.calls.map(([request]) => [request.method, new URL(request.url).pathname, request.headers.get("X-Muse-Account")])).toEqual([
      ["GET", "/admin/approvals/pending", PRIMARY_ACCOUNT_ID], ["POST", `/admin/approvals/${targetId}/allow`, "backup"],
    ]);
    const outputs = state.storage.sql.exec<{ state: string; result: string }>("SELECT state,result FROM tasks ORDER BY id").toArray();
    expect(outputs.map((row) => row.state)).toEqual(["failed", "failed", "failed", "succeeded", "succeeded"]);
    expect(outputs[3].result).toContain(`/approve ${PRIMARY_ACCOUNT_ID} ${targetId}`);
    expect(outputs[4].result).toContain("Muse 已接受");
  });
});
