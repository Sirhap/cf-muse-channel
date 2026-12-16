import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import { NativeConversations } from "../src/managed/native";
import { BotHub } from "../src/managed/bot-hub";
import type { Incoming } from "../src/managed/protocol";
import type { MuseRpc } from "../src/noise";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const owner = { account: "primary-account", vm: "vm" };
const slot = "wecom-00000000-0000-0000-0000-000000000111";
const config = { account: "bot", secret: "private-fixture", enabled: true, allowedSenders: ["alice"] };
const message: Incoming = { account: "bot", channel: "wecom", id: "one", sender: "alice",
  chat: "alice", group: false, text: "/ping", context: "" };

it("keeps an idle additional bot off the 30-second loop and rejects late or foreign batches", async () => {
  await runInDurableObject(env.MOBILE.getByName(slot), async (_, state) => {
    const installBotGateway = vi.fn(async () => true);
    const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true",
      MOBILE: { idFromName: (key: string) => env.MOBILE.idFromName(key), getByName: () => ({ installBotGateway }) },
    } as unknown as Env);
    const store = new ManagedStore(state.storage.sql);
    expect(runtime.setManagedBotScope(slot)).toBe(true);
    store.sql.exec("INSERT INTO config VALUES ('wecom',?)", JSON.stringify(config));
    store.set("bot-gateway-revision", 2);
    await runtime.alarm();
    expect(installBotGateway).toHaveBeenCalledOnce();
    expect(await state.storage.getAlarm()).toBeNull();
    expect(await runtime.receiveBotBatch(1, [message])).toBe(false);
    expect(await runtime.receiveBotBatch(2, [{ ...message, account: "other" }])).toBe(false);
    expect(await runtime.receiveBotBatch(2, [{ ...message, sender: "revoked" }])).toBe(false);
    expect(store.sql.exec("SELECT id FROM tasks").toArray()).toHaveLength(0);
    expect(await runtime.ensureAlarm()).toBe(false);
    expect(installBotGateway).toHaveBeenCalledOnce();
  });
});

it("resumes WeCom handoffs after restart, in order, without persisting the bot credential on the hub", async () => {
  await runInDurableObject(env.MOBILE.getByName("channels"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const calls: Promise<void>[] = [];
    const receiveBotBatch = vi.fn(async (_rev: number, _messages: Incoming[]) => true);
    const wake = vi.fn(async () => {});
    const create = () => new BotHub(store, { getByName: () => ({ receiveBotBatch }) } as unknown as Env["MOBILE"],
      () => [{ slot, channel: "wecom", account: config.account }], p => calls.push(p), wake);
    const hub = create();
    const peer = new WebSocketPair();
    peer[1].accept();
    peer[1].addEventListener("message", e => peer[1].send(JSON.stringify({ headers: JSON.parse(String(e.data)).headers, errcode: 0 })));
    vi.stubGlobal("fetch", async () => new Response(null, { status: 101, webSocket: peer[0] }));
    try {
      expect(hub.install(slot, 2, config, "")).toBe(true);
      expect(hub.install(slot, 1, config, "")).toBe(false);
      expect(() => hub.install(slot, 3, { ...config, account: "other" }, "")).toThrow("unregistered_bot");
      hub.tick();
      await Promise.all(calls);
      receiveBotBatch.mockRejectedValueOnce(new Error("lost acknowledgement"));
      const incoming = { cmd: "aibot_msg_callback", body: {
        msgid: "one", from: { userid: "alice" }, msgtype: "text", text: { content: "/ping" },
      } };
      peer[1].send(JSON.stringify(incoming));
      await vi.waitFor(() => expect(receiveBotBatch).toHaveBeenCalledOnce());
      await Promise.all(calls);
      expect(store.sql.exec("SELECT count(*) n FROM bot_handoffs").one().n).toBe(1);
      expect(JSON.stringify(store.sql.exec("SELECT * FROM metadata").toArray())).not.toContain(config.secret);
      hub.get(slot, 2)!.close();
      const restarted = create();
      restarted.install(slot, 3, { ...config, enabled: false }, "");
      expect(restarted.needsAlarm()).toBe(true);
      restarted.tick();
      await Promise.all(calls);
      expect(receiveBotBatch.mock.calls[1]).toEqual(receiveBotBatch.mock.calls[0]);
      expect(restarted.needsAlarm()).toBe(false);
    } finally { peer[1].close(); }
  });
});

it("skips unchanged empty WeChat cursor writes, commits the next cursor, and respects cancellation", async () => {
  await runInDurableObject(env.MOBILE.getByName("wechat-budget"), async (instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    store.sql.exec("INSERT INTO config VALUES ('weixin',?)", JSON.stringify(config));
    store.set("weixin_cursor", "current");
    const controller = new AbortController();
    const cursors: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      cursors.push(JSON.parse(String(init.body)).get_updates_buf);
      if (cursors.length === 3) controller.abort();
      return Response.json({ ret: 0, get_updates_buf: ["current","next","ignored"][cursors.length-1], msgs: [] });
    });
    const io = instance as unknown as { pollWeixin(config: object, signal: AbortSignal): Promise<void>; store: ManagedStore };
    const writes = vi.spyOn(io.store, "set");
    await io.pollWeixin(config, controller.signal);
    expect(cursors).toEqual(["current", "current", "next"]);
    expect(writes.mock.calls.filter(([key]) => key === "weixin_cursor")).toEqual([["weixin_cursor", "next"]]);
    expect(store.get("weixin_cursor")).toBe("next");
  });
});

it("slows only drained histories while pending replies, turns, and due retry cursors remain eligible", async () => {
  await runInDurableObject(env.MOBILE.getByName("history-budget"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const rpc = { call: async () => ({ chat_events: [], has_more: false }) } as unknown as MuseRpc;
    const native = new NativeConversations(store, op => op(rpc, owner), op => state.storage.transactionSync(op), vi.fn(), async () => []);
    const now = Date.now();
    const task = store.ingest(message)!;
    store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked,muse_account,muse_vm)
      VALUES('session',?,0,?,5,0,?,?,?)`, task.conversation,task.route,now,owner.account,owner.vm);
    expect(native.dueSessions(now + 299999)).toHaveLength(0);
    expect(native.dueSessions(now + 300000)).toHaveLength(1);
    expect(native.nextIdleCheck(now + 299999)).toBe(now + 300000);
    store.sql.exec("UPDATE native_sessions SET awaiting=1");
    expect(native.dueSessions(now + 60000)).toHaveLength(1);
    expect(native.nextIdleCheck(now + 59000)).toBe(now + 60000);
    store.sql.exec("INSERT INTO native_pending_assistant VALUES ('session','m',1,0)");
    expect(native.dueSessions(now)).toHaveLength(1);
    store.sql.exec("DELETE FROM native_pending_assistant");
    native.turns.claim(task, "session", "dev", now);
    expect(native.dueSessions(now)).toHaveLength(1);
    store.sql.exec("UPDATE native_sessions SET history_retry_at=?,gadget_history_denied=1", now + 10000);
    expect(native.nextIdleCheck(now)).toBeNull();
    expect(native.nextHistoryRetry()).toBe(now + 10000);
    expect(native.dueSessions(now)).toHaveLength(0);
    expect(native.dueSessions(now + 10000)).toHaveLength(1);
  });
});

it("preserves the first deadline when retries race a background wake", async () => {
  await runInDurableObject(env.MOBILE.getByName("wake-race"), async (instance, state) => {
    const runtime = instance as unknown as { wakeWithin(ms: number): Promise<void> };
    await Promise.all([runtime.wakeWithin(5000), runtime.wakeWithin(300000)]);
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 5000);
    await state.storage.deleteAlarm();
  });
});

it("keeps the slot's one-minute deadline after an early wake and scans settled history 288 times per day", async () => {
  const slot = "wecom-00000000-0000-0000-0000-000000000112";
  await runInDurableObject(env.MOBILE.getByName(slot), async (_, state) => {
    let now = Date.now() + 60000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const installBotGateway = vi.fn(async () => true);
    const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true",
      MOBILE: { idFromName: (key: string) => env.MOBILE.idFromName(key), getByName: () => ({ installBotGateway }) },
    } as unknown as Env);
    const store = new ManagedStore(state.storage.sql);
    expect(runtime.setManagedBotScope(slot)).toBe(true);
    store.sql.exec("INSERT INTO config VALUES ('wecom',?)", JSON.stringify(config));
    const task = store.ingest(message)!;
    store.sql.exec("UPDATE tasks SET state='succeeded' WHERE id=?", task.id);
    store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked,muse_account,muse_vm)
      VALUES('quiet',?,0,?,5,1,?,?,?)`, task.conversation, task.route, now - 59000, owner.account, owner.vm);
    const history = vi.fn(async () => ({ chat_events: [], has_more: false }));
    const socket = vi.spyOn(runtime as unknown as { socket(): Promise<unknown> }, "socket")
      .mockImplementation(async () => ({ owner, client: { call: history, alive: true, close() {} }, transport: "cookie" }));
    await runtime.alarm();
    expect(await state.storage.getAlarm()).toBe(now + 1000);
    expect(history).not.toHaveBeenCalled();
    now += 1000;
    await state.storage.deleteAlarm();
    await runtime.alarm();
    expect(history).toHaveBeenCalledOnce();
    expect(await state.storage.getAlarm()).toBe(now + 60000);
    store.sql.exec("UPDATE native_sessions SET awaiting=0");
    history.mockClear();
    socket.mockClear();
    const end = now + 86400000;
    let alarms = 0;
    while (now < end && alarms < 500) {
      const next = await state.storage.getAlarm();
      if (next === null || next <= now) throw new Error("slot alarm stalled");
      now = next;
      await state.storage.deleteAlarm();
      await runtime.alarm();
      alarms++;
    }
    await state.storage.deleteAlarm();
    expect(now).toBe(end);
    expect(alarms).toBe(289); // one previously scheduled waiting check, then 288 settled checks
    expect(history).toHaveBeenCalledTimes(288);
    expect(socket).toHaveBeenCalledTimes(288);
    expect(installBotGateway).toHaveBeenCalledOnce();
  });
}, 20000);

it("backs off only reconciled subscriptions and keeps the fast path for partial, failed or manual checks", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-budget"), async (_, state) => {
    const ready = vi.fn(async () => ["secondary"]);
    const fetch = vi.fn(async (_r: Request) => Response.json({ ok: true, reconciled: true, accepted_total: 7 }));
    const credentials = new MuseCredentials(state, { ...env, AUTO_APPROVAL_ENABLED: "true", AUTO_APPROVAL_EVENTS_ENABLED: "true",
      MANAGED_CHANNELS_ENABLED: "true", MOBILE: { getByName: () => ({ approvalEventAccounts: ready }) },
      CREDENTIALS: { getByName: () => ({ fetch }) },
    } as unknown as Env);
    credentials.managedAccountIds();
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=0");
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES ('secondary','S',1,1)");
    const poll = () => credentials.poll("durable_object_alarm");
    expect(await poll()).toMatchObject({ accounts_polled: 1 });
    expect(await poll()).toMatchObject({ accounts_polled: 0, event_accounts: ["secondary"], total_accepted: 7 });
    await credentials.alarm();
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + 100000);
    expect(fetch).toHaveBeenCalledOnce();
    await credentials.resumeApprovalPolling("secondary");
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10000);
    expect(await poll()).toMatchObject({ accounts_polled: 1 });
    await credentials.checkApprovalEvent("secondary");
    expect((await fetch.mock.calls.at(-1)![0].json()).source).toBe("approval_event");
    expect(await credentials.poll("manual")).toMatchObject({ accounts_polled: 1 });
    ready.mockResolvedValueOnce([]);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, reconciled: false, pending: 15 }));
    expect(await poll()).toMatchObject({ accounts_polled: 1 });
    expect(await poll()).toMatchObject({ accounts_polled: 1 });
    state.storage.sql.exec("UPDATE muse_accounts SET generation=2 WHERE id='secondary'");
    expect(await poll()).toMatchObject({ accounts_polled: 1 });
    await state.storage.deleteAlarm();
  });
});

it("defers explicit missing credentials without hiding transient errors or blocking a reimport", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-unavailable"), async (_, state) => {
    const fetch = vi.fn(async () => Response.json({ ok: false, unavailable: false }));
    const credentials = new MuseCredentials(state, { ...env, AUTO_APPROVAL_ENABLED: "true",
      CREDENTIALS: { getByName: () => ({ fetch }) } } as unknown as Env);
    credentials.managedAccountIds();
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=0");
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES ('secondary','S',1,1)");
    const poll = () => credentials.poll("durable_object_alarm");
    await poll();
    fetch.mockResolvedValueOnce(Response.json({ ok: false, unavailable: true }));
    await poll();
    expect(await poll()).toMatchObject({ ok: false, accounts_polled: 0, unavailable_accounts: ["secondary"] });
    expect(fetch).toHaveBeenCalledTimes(2);
    await credentials.resumeApprovalPolling("secondary");
    expect(await poll()).toMatchObject({ ok: false, accounts_polled: 1 });
    expect(fetch).toHaveBeenCalledTimes(3);
    await state.storage.deleteAlarm();
  });
});

it("keeps five-minute reconciliation while avoiding idle alarms and secondary calls for a simulated day", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-day"), async (_, state) => {
    let now = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const ready = vi.fn(async () => [owner.account, "secondary"]);
    const secondary = vi.fn(async () => Response.json({ ok: true, reconciled: true, accepted_total: 1 }));
    const credentials = new MuseCredentials(state, { ...env,
      AUTO_APPROVAL_ENABLED: "true", MANAGED_CHANNELS_ENABLED: "true",
      AUTO_APPROVAL_EVENTS_ENABLED: "true", AUTO_APPROVAL_POLICY_JSON: '{"rules":[]}',
      MOBILE: { getByName: () => ({ approvalEventAccounts: ready }) },
      CREDENTIALS: { getByName: () => ({ fetch: secondary }) },
    } as unknown as Env);
    const checks: number[] = [];
    const rpc = { call: async () => { checks.push(now); return { pending_approvals: [] }; } } as unknown as MuseRpc;
    vi.spyOn(credentials as unknown as { useApprovalRpc(fn: (rpc: MuseRpc) => Promise<unknown>): Promise<unknown> },
      "useApprovalRpc").mockImplementation(fn => fn(rpc));
    credentials.managedAccountIds();
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES ('secondary','S',1,1)");
    const end = now + 86_400_000;
    let alarms = 0;
    while (now < end && alarms < 3000) {
      await state.storage.deleteAlarm();
      await credentials.alarm();
      const next = await state.storage.getAlarm();
      if (next === null || next <= now) throw new Error("alarm stalled");
      now = next;
      alarms++;
    }
    await state.storage.deleteAlarm();
    expect(now).toBeGreaterThanOrEqual(end);
    expect(alarms).toBeLessThanOrEqual(1200);
    expect(ready.mock.calls.length).toBeLessThanOrEqual(900);
    expect(checks).toHaveLength(288);
    expect(secondary).toHaveBeenCalledTimes(288);
    expect(checks.slice(1).every((time, i) => time - checks[i] <= 300_000)).toBe(true);
    // Previous 30s cadence: secondary on every alarm; primary readiness between five-minute checks.
    // Count only approval scheduling and these RPCs, not cron, upstream traffic or cold starts.
    const baselineAlarms = 86400000 / 30000;
    const baselineCrossDo = baselineAlarms * 2 - 288;
    const crossDo = ready.mock.calls.length + secondary.mock.calls.length;
    expect(alarms).toBeLessThan(baselineAlarms / 2);
    expect(crossDo).toBeLessThan(baselineCrossDo / 4);
    console.info("Free approval idle day", { baselineAlarms, alarms, baselineCrossDo, crossDo,
      readiness: ready.mock.calls.length, primary: checks.length, secondary: secondary.mock.calls.length });
  });
}, 20000);

it("shares one live Cookie connection for event hints and user sessions and restores polling after disconnect", async () => {
  await runInDurableObject(env.MOBILE.getByName("secondary-live-stream"), async (_, state) => {
    const target = { account: "secondary", vm: "secondary-vm" };
    const callbacks = new Map<string, (value: unknown) => void>();
    const streams = Promise.withResolvers<void>();
    const client = {
      alive: true, close: vi.fn(),
      subscribe: vi.fn((_path, body, fn) => {
        callbacks.set(body.session_id ?? "approval", fn);
        return streams.promise;
      }),
    } as unknown as MuseRpc;
    const resumeApprovalPolling = vi.fn(async () => {});
    const checkApprovalEvent = vi.fn(async () => {});
    const runtime = new ManagedChannels(state, { ...env,
      CREDENTIALS: { getByName: () => ({ resumeApprovalPolling, checkApprovalEvent }) },
    } as unknown as Env);
    const internal = runtime as unknown as {
      socket(): Promise<unknown>;
      rpc(fn: (rpc: MuseRpc) => Promise<void>, owner: typeof target): Promise<void>;
      watch(session: string, owner: typeof target): Promise<void>;
    };
    const socket = vi.spyOn(internal, "socket").mockResolvedValue({ owner: target, client, approvalEvents: true, transport: "cookie" });
    await internal.rpc(async () => {}, target);
    expect(runtime.approvalEventAccounts()).toEqual([]);
    expect(callbacks.has("approval")).toBe(true);
    callbacks.get("approval")!({ event: "approvals.snapshot", payload: { pending_approvals: [{approval_id:"item"}] } });
    expect(checkApprovalEvent).toHaveBeenCalledWith("secondary");
    expect(runtime.approvalEventAccounts()).toEqual(["secondary"]);
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
    const store = new ManagedStore(state.storage.sql);
    const task = store.ingest(message)!;
    store.sql.exec("UPDATE tasks SET session='session',state='submitting' WHERE id=?", task.id);
    await internal.watch("session", target);
    expect(callbacks.has("session")).toBe(true);
    expect(socket).toHaveBeenCalledOnce();
    streams.resolve();
    await vi.waitFor(() => expect(resumeApprovalPolling).toHaveBeenCalledWith("secondary"));
    expect(runtime.approvalEventAccounts()).toEqual([]);
  });
});

it("combines the five-minute alarm check with Gadget maintenance in one RPC", async () => {
  const { default: worker } = await import("../src/index");
  const check = vi.fn(async () => true);
  const extraCheck = vi.fn(async () => {});
  await worker.scheduled({ cron: "*/5 * * * *" } as ScheduledController, {
    ...env, AUTO_APPROVAL_ENABLED: "true", MANAGED_CHANNELS_ENABLED: "false",
    CREDENTIALS: { getByName: () => ({ renewDueGadgets: check, ensureAlarm: extraCheck }) },
  } as unknown as Env);
  expect(check).toHaveBeenCalledOnce();
  expect(extraCheck).not.toHaveBeenCalled();
});

it("resumes polling immediately across VM replacement, oversized snapshots and explicit reset", async () => {
  await runInDurableObject(env.MOBILE.getByName("approval-replace"), async (_, state) => {
    const resumeApprovalPolling = vi.fn(async () => {});
    const checkApprovalEvent = vi.fn(async () => {});
    const runtime = new ManagedChannels(state, { ...env,
      CREDENTIALS: { getByName: () => ({ resumeApprovalPolling, checkApprovalEvent }) },
    } as unknown as Env);
    const internal = runtime as unknown as {
      socket(): Promise<unknown>;
      rpc(fn: () => Promise<void>, target: typeof owner): Promise<void>;
    };
    const callbacks: ((value: unknown) => void)[] = [];
    const stream = Promise.withResolvers<void>();
    const socket = vi.spyOn(internal, "socket");
    const connect = async (vm: string) => {
      const target = { account: owner.account, vm };
      const client = {
        alive: true, close() {},
        subscribe: (_path: string, _body: unknown, receive: (event: unknown) => void) => {
          callbacks.push(receive);
          return stream.promise;
        },
      };
      socket.mockResolvedValueOnce({ owner: target, client, approvalEvents: true, transport: "cookie" });
      await internal.rpc(async () => {}, target);
      return client;
    };
    const snapshot = (count: number) => ({ event: "approvals.snapshot", payload: {
      pending_approvals: Array.from({ length: count }, (_, i) => ({ approval_id: "test-" + i })),
    } });
    try {
      const original = await connect("old");
      callbacks[0](snapshot(0));
      expect(runtime.primaryApprovalSubscriptionReady()).toBe(true);
      await connect("new");
      expect(resumeApprovalPolling).toHaveBeenCalledWith(owner.account);
      callbacks[0](snapshot(1));
      callbacks[1](snapshot(0));
      expect(checkApprovalEvent).not.toHaveBeenCalled();
      expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
      original.alive = false;
      expect(runtime.primaryApprovalSubscriptionReady()).toBe(true);
      callbacks[1](snapshot(11));
      callbacks[1](snapshot(11));
      expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
      expect(resumeApprovalPolling).toHaveBeenCalledTimes(2);
      callbacks[1](snapshot(0));
      await runtime.fetch(new Request("https://internal/admin/managed/reconnect-muse", { method: "POST" }));
      expect(resumeApprovalPolling).toHaveBeenCalledTimes(3);
      callbacks[1](snapshot(1));
      expect(checkApprovalEvent).not.toHaveBeenCalled();
      expect(runtime.approvalEventAccounts()).toEqual([]);
    } finally { stream.resolve(); }
  });
});

it("rotates stalled quiet-history batches without limiting active sessions", async () => {
  await runInDurableObject(env.MOBILE.getByName("quiet-rotation"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const native = new NativeConversations(store, vi.fn(), op => state.storage.transactionSync(op), vi.fn(), async () => []);
    const now = Date.now();
    for (let i = 0; i < 15; i++) {
      const task = store.ingest({ ...message, id: "m" + i, chat: "chat" + i, sender: "user" + i })!;
      store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,awaiting,last_checked,muse_account,muse_vm)
        VALUES(?,?,0,?,5,?,?,?,?)`, "session" + i, task.conversation, task.route, Number(i >= 12), now - 300000, owner.account, owner.vm);
    }
    const batches = [native.dueSessions(now), native.dueSessions(now + 15000)];
    for (const batch of batches) {
      expect(batch.filter(s => s.awaiting)).toHaveLength(3);
      expect(batch.filter(s => !s.awaiting)).toHaveLength(8);
    }
    expect(new Set(batches.flat().map(s => s.session)).size).toBe(15);
  });
});
