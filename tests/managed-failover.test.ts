import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import { APPROVAL_EVENTS_HEADER } from "../src/approval-policy";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_COOKIE_EXPIRED_HEADER, MUSE_EXCLUDED_ACCOUNTS_HEADER, MUSE_GADGET_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";
import type { Incoming } from "../src/managed/protocol";
import { ManagedChannels } from "../src/managed/runtime";
import { MuseRpc } from "../src/noise";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function upstreamSocket(headers: HeadersInit = {}) {
  const [client, peer] = Object.values(new WebSocketPair());
  peer.accept();
  return new Response(null, { status: 101, headers, webSocket: client });
}

const gadget = { accessToken: "fixture-stale-device", refreshToken: "fixture-refresh", sdkToken: "fixture-sdk", deviceId: "fixture-device" };

it("continues an expired-Cookie session through a Gadget only on the session's exact VM", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("managed-exact-gadget"), async (_instance, state) => {
    const credentials = new MuseCredentials(state, { ...env, AUTO_APPROVAL_ENABLED: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true", MANAGED_CHANNELS_ENABLED: "true" } as unknown as Env);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,is_default,enabled,created_at) VALUES (?, '主账号',1,1,0)", PRIMARY_ACCOUNT_ID);
    state.storage.sql.exec("INSERT INTO gadget_credentials (account_id,value,verified_at,next_refresh_at) VALUES (?,?,?,?)",
      PRIMARY_ACCOUNT_ID, JSON.stringify(gadget), Date.now(), Date.now() + 60_000);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms === 20_000 ? 5 : ms));
    let upgradeSignal: AbortSignal | null | undefined;
    const fetcher = vi.fn(async (input: string | URL, options?: RequestInit) => {
      const url = new URL(input);
      const auth = new Headers(options?.headers).get("Authorization");
      if (url.pathname === "/api/auth/check") return new Response(null, { status: 401 });
      if (url.pathname === "/device_token/refresh") return Response.json({ access_token: "fixture-rotated", refresh_token: "fixture-next" });
      if (url.pathname === "/fetch_vms") {
        if (auth === "Bearer fixture-stale-device") return new Response(null, { status: 401 });
        expect(auth).toBe("Bearer fixture-rotated");
        return Response.json({ vm_list: [{ vm_id: "different-vm", vm_auth_token: "other", default: true },
          { vm_id: "session-vm", vm_auth_token: "exact-vm-edge-token" }] });
      }
      if (url.pathname === "/v1/noise") {
        upgradeSignal = options?.signal;
        expect(url.searchParams.get("vm_id")).toBe("session-vm");
        expect(url.searchParams.has("auth_token")).toBe(false);
        expect(auth).toBe("Bearer exact-vm-edge-token");
        return upstreamSocket();
      }
      throw new Error("unexpected upstream path");
    });
    vi.stubGlobal("fetch", fetcher);
    const upgrade = (vm: string) => credentials.fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, { headers: {
      Upgrade: "websocket", [MUSE_ACCOUNT_HEADER]: PRIMARY_ACCOUNT_ID, [MUSE_VM_HEADER]: vm, [APPROVAL_EVENTS_HEADER]: "1",
    } }));
    const socket = await upgrade("session-vm");
    expect(socket.status).toBe(101);
    expect(socket.headers.get(MUSE_VM_HEADER)).toBe("session-vm");
    expect(socket.headers.get(MUSE_GADGET_HEADER)).toBe("1");
    expect(socket.headers.has(APPROVAL_EVENTS_HEADER)).toBe(false);
    socket.webSocket!.accept();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(upgradeSignal?.aborted).toBe(false);
    socket.webSocket!.close();
    expect((await upgrade("missing-vm")).status).toBe(503);
    expect(fetcher.mock.calls.map(([x]) => new URL(x).pathname).filter((path) => path === "/v1/noise" || path === "/device_token/refresh"))
      .toEqual(["/device_token/refresh", "/v1/noise"]);
  });
});

it("includes a Gadget-only backup when opening an unpinned channel session", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("managed-gadget-backup"), async (_instance, state) => {
    const backup = "gadget-backup";
    const secondary = vi.fn(async (request: Request) => new URL(request.url).pathname === "/admin/cookie"
      ? Response.json({ configured: false, needs_login: false })
      : Response.json({ error: "cookie_not_configured" }, { status: 503 }));
    const credentials = new MuseCredentials(state, { ...env, CREDENTIALS: { getByName: () => ({ fetch: secondary }) } } as unknown as Env);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,is_default,enabled,created_at) VALUES (?, '主账号',1,1,0),(?, '备用',0,0,1)", PRIMARY_ACCOUNT_ID, backup);
    state.storage.sql.exec("INSERT INTO gadget_credentials (account_id,value,verified_at) VALUES (?,?,?)", backup, JSON.stringify(gadget), Date.now());
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL) => {
      const path = new URL(input).pathname;
      if (path === "/api/auth/check") return new Response(null, { status: 401 });
      if (path === "/fetch_vms") return Response.json({ vm_list: [{ vm_id: "backup-vm", vm_auth_token: "fixture-edge" }] });
      if (path === "/v1/noise") return upstreamSocket();
      throw new Error("unexpected upstream path");
    }));
    const toggle = await credentials.fetch(new Request("https://internal/admin/accounts", {
      method: "POST", body: JSON.stringify({ action: "toggle", id: backup, enabled: true }),
    }));
    expect(toggle.status).toBe(200);
    const response = await credentials.fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, { headers: { Upgrade: "websocket" } }));
    expect(response.status).toBe(101);
    expect(response.headers.get(MUSE_ACCOUNT_HEADER)).toBe(backup);
    expect(response.headers.get(MUSE_VM_HEADER)).toBe("backup-vm");
    response.webSocket!.accept();
    response.webSocket!.close();
  });
});

it.each(["expired", "temporary", "noise"])("prompts for /new after a %s failure and sends only the new message to the backup", async (failure) => {
  await runInDurableObject(env.MOBILE.getByName("managed-failover-new-" + failure), async (_instance, state) => {
    const backup = "secondary";
    let expired = false;
    let handshakeAccount = PRIMARY_ACCOUNT_ID;
    let rejectHandshake = false;
    const submissions: { account: string; session: string; text: string }[] = [];
    const sockets = vi.fn(async (request: Request) => {
      const account = request.headers.get(MUSE_ACCOUNT_HEADER)
        ?? (request.headers.get(MUSE_EXCLUDED_ACCOUNTS_HEADER)?.split(",").includes(PRIMARY_ACCOUNT_ID) ? backup : PRIMARY_ACCOUNT_ID);
      handshakeAccount = account;
      rejectHandshake = false;
      if (expired && account === PRIMARY_ACCOUNT_ID && request.headers.has(MUSE_VM_HEADER)) {
        expect(request.headers.get(MUSE_VM_HEADER)).toBe("vm-primary-account");
        if (failure === "noise") {
          rejectHandshake = true;
          return upstreamSocket({ [MUSE_ACCOUNT_HEADER]: account, [MUSE_VM_HEADER]: "vm-primary-account",
            [MUSE_GADGET_HEADER]: "1", [MUSE_COOKIE_EXPIRED_HEADER]: "1" });
        }
        if (failure === "temporary") return Response.json({ error: "managed_gadget_temporary" }, { status: 503 });
        return Response.json({ error: "cookie_requires_login" }, { status: 503 });
      }
      return upstreamSocket({ [MUSE_ACCOUNT_HEADER]: account,
        [MUSE_VM_HEADER]: expired && account === PRIMARY_ACCOUNT_ID ? "other-primary-vm" : "vm-" + account });
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      if (rejectHandshake) { socket.close(); throw new Error("Noise handshake failed"); }
      const account = handshakeAccount;
      return { alive: true, close: () => socket.close(), call: async (path: string) => {
        if (path === "/session/start") return { session_id: "session-" + account };
        return { chat_events: [], has_more: false };
      }, open: async (_path: string, _service: number, _method: string, body: { session_id: string; items: { text: string }[] }) => {
        submissions.push({ account, session: body.session_id, text: body.items[0].text });
      } } as unknown as MuseRpc;
    });
    const runtime = new ManagedChannels(state, { ...env, CREDENTIALS: { getByName: () => ({ fetch: sockets }) } } as unknown as Env);
    const local = runtime as unknown as { ingest(input: Incoming): void; pump(): Promise<void>; deliver(): Promise<void>; closeMuse(): void; watch(): Promise<void> };
    vi.spyOn(local, "deliver").mockResolvedValue(undefined);
    vi.spyOn(local, "watch").mockResolvedValue(undefined);
    const receive = (id: string, text: string) => local.ingest({ id, text, channel: "weixin", account: "bot", chat: "alice",
      sender: "alice", group: false, context: "fixture-context" });
    receive("submitted", "old submitted message");
    await local.pump();
    expired = true;
    local.closeMuse();
    receive("blocked", "blocked in old conversation");
    await local.pump();
    const blocked = state.storage.sql.exec<{ state: string; result: string }>("SELECT state,result FROM tasks WHERE message_id='blocked'").one();
    expect(blocked.state).toBe(failure === "expired" ? "failed" : "queued");
    const notices = state.storage.sql.exec<{ text: string }>("SELECT text FROM outbound").toArray();
    expect(notices.some(({ text }) => text.includes("/new"))).toBe(true);
    expect(submissions).toHaveLength(1);
    receive("new-command", "/new");
    receive("after-new", "new conversation message");
    await local.pump();
    expect(submissions).toEqual([
      { account: PRIMARY_ACCOUNT_ID, session: "session-primary-account", text: "old submitted message" },
      { account: backup, session: "session-secondary", text: "new conversation message" },
    ]);
    expect(state.storage.sql.exec<{ state: string }>("SELECT state FROM tasks WHERE message_id='submitted'").one().state).toBe("submitted");
    expect(state.storage.sql.exec<{ state: string }>("SELECT state FROM tasks WHERE message_id='blocked'").one().state).toBe("failed");
    local.closeMuse();
  });
});

it("tries the next account after failed Noise handshakes and keeps both VMs of the backup connected", async () => {
  await runInDurableObject(env.MOBILE.getByName("managed-handshake-and-vm-isolation"), async (_instance, state) => {
    const backup = "secondary";
    let offeredVm = "first-backup-vm";
    let handshakeVm = "";
    const attempts: string[] = [];
    const messages: [string, string][] = [];
    const closed: string[] = [];
    const fetch = vi.fn(async (request: Request) => {
      const account = request.headers.get(MUSE_ACCOUNT_HEADER)
        ?? (request.headers.get(MUSE_EXCLUDED_ACCOUNTS_HEADER)?.includes(PRIMARY_ACCOUNT_ID) ? backup : PRIMARY_ACCOUNT_ID);
      const gadget = request.headers.has(MUSE_GADGET_HEADER);
      handshakeVm = account === PRIMARY_ACCOUNT_ID ? "unusable-vm" : request.headers.get(MUSE_VM_HEADER) ?? offeredVm;
      attempts.push(`${handshakeVm}:${gadget ? "gadget" : "cookie"}`);
      return upstreamSocket({ [MUSE_ACCOUNT_HEADER]: account, [MUSE_VM_HEADER]: handshakeVm,
        ...(gadget ? { [MUSE_GADGET_HEADER]: "1" } : {}) });
    });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      const vm = handshakeVm;
      if (vm === "unusable-vm") { socket.close(); throw new Error("Noise handshake failed"); }
      return { alive: true, close: () => { closed.push(vm); socket.close(); }, call: async () => ({ session_id: "session-" + vm }),
        open: async (_path: string, _service: number, _method: string, body: { items: { text: string }[] }) => {
          messages.push([vm, body.items[0].text]);
        } } as unknown as MuseRpc;
    });
    const reportManagedHandshake = vi.fn(async (_account: string, _ok: boolean) => {});
    const runtime = new ManagedChannels(state, { ...env, CREDENTIALS: { getByName: () => ({ fetch, reportManagedHandshake }) } } as unknown as Env);
    const local = runtime as unknown as { ingest(input: Incoming): void; pump(): Promise<void>; deliver(): Promise<void>; watch(): Promise<void>; closeMuse(): void };
    vi.spyOn(local, "deliver").mockResolvedValue(undefined);
    vi.spyOn(local, "watch").mockResolvedValue(undefined);
    const receive = async (id: string, chat: string) => {
      local.ingest({ id, text: id, channel: "weixin", account: "bot", chat, sender: chat, group: false, context: "fixture" });
      await local.pump();
    };
    await receive("message-one", "first-chat");
    expect(attempts).toEqual(["unusable-vm:cookie", "unusable-vm:gadget", "first-backup-vm:cookie"]);
    expect(reportManagedHandshake.mock.calls).toEqual([[PRIMARY_ACCOUNT_ID, false], [backup, true]]);
    offeredVm = "second-backup-vm";
    await receive("message-two", "second-chat");
    const afterSecond = attempts.length;
    await receive("message-three", "first-chat");
    expect(attempts).toHaveLength(afterSecond);
    expect(closed).toEqual([]);
    expect(messages).toEqual([["first-backup-vm", "message-one"], ["second-backup-vm", "message-two"], ["first-backup-vm", "message-three"]]);
    local.closeMuse();
  });
});

it("uses the actual Gadget connection for live receipts before submitting and does not replay when history is denied", async () => {
  await runInDurableObject(env.MOBILE.getByName("managed-gadget-live-receipt"), async (_instance, state) => {
    const session = "gadget-owned-side-chat";
    const fetch = vi.fn(async () => upstreamSocket({
      [MUSE_ACCOUNT_HEADER]: PRIMARY_ACCOUNT_ID, [MUSE_VM_HEADER]: "owned-vm", [MUSE_GADGET_HEADER]: "1",
    }));
    let heard: ((event: unknown) => void) | undefined;
    let finish = () => {};
    const subscribe = vi.fn(async (_path: string, _body: unknown, onEvent: (event: unknown) => void) => {
      heard = onEvent;
      await new Promise<void>((resolve) => { finish = resolve; });
    });
    const open = vi.fn(async (_path: string, _service: number, _method: string, body: { node_id: string; items: { text: string }[] }) => {
      expect(heard).toBeDefined();
      heard?.({ event: "message.user", payload: { session_id: session, message_id: "input-id",
        display_text: body.items[0].text, metadata: { client_device_id: body.node_id } } });
      const final = { event: "delta.message_done", payload: { session_id: session, message_id: "reply-id",
        reply_to_message_id: "input-id", display_text: "verified final" } };
      heard?.(final); heard?.(final);
      throw new Error("connection result unknown after a real receipt");
    });
    const history = vi.fn(async () => { throw new Error("rpc_http_403"); });
    vi.spyOn(MuseRpc, "connect").mockImplementation(async (socket) => {
      socket.accept();
      return { alive: true, close: () => socket.close(), open, subscribe,
        openCall: (path: string, service: number, method: string, body: { node_id: string; items: { text: string }[] }) => {
          const sent = open(path, service, method, body);
          return { sent, response: Promise.resolve({}) };
        },
        call: async (path: string) => path === "/session/start" ? { session_id: session }
          : path.startsWith("/chat/history") ? history() : { session_id: session, status: "completed" },
      } as unknown as MuseRpc;
    });
    const runtime = new ManagedChannels(state, { ...env, CREDENTIALS: { getByName: () => ({ fetch }) } } as unknown as Env);
    const local = runtime as unknown as { ingest(input: Incoming): void; pump(scan?: boolean): Promise<void>; deliver(): Promise<void>; closeMuse(): void };
    vi.spyOn(local, "deliver").mockResolvedValue(undefined);
    try {
      local.ingest({ id: "gadget-input", text: "test input", channel: "weixin", account: "bot", chat: "fixture",
        sender: "fixture", group: false, context: "fixture" });
      await local.pump(true);
      await local.pump(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
      expect(history).toHaveBeenCalledTimes(1);
      expect(state.storage.sql.exec("SELECT state FROM tasks WHERE message_id='gadget-input'").one()).toEqual({ state: "submitted" });
      expect(state.storage.sql.exec("SELECT text FROM outbound").toArray()).toEqual([{ text: "verified final" }]);
      expect(state.storage.sql.exec("SELECT cursor,gadget_history_denied FROM native_sessions").one()).toEqual({
        cursor: 0, gadget_history_denied: 1,
      });
    } finally { finish(); local.closeMuse(); }
  });
});
