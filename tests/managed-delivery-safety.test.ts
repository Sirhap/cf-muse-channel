import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { MuseRpc } from "../src/noise";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import { OutboxRelay, outboxPath } from "../src/managed/outbox";
import type { Incoming } from "../src/managed/protocol";
import type { OwnedRpc } from "../src/managed/muse-owner";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const owner = { account: "primary-account", vm: "fixture-vm" };
const config = (account: string, user = "alice") => ({
  enabled: true, account, allowedSenders: [user], secret: "fixture",
});
const input = (id: string, channel: "weixin" | "wecom" = "weixin", user = "alice"): Incoming => ({
  id, channel, account: channel, sender: user, chat: user, group: false, context: "ctx-" + id, text: id,
});
const post = (action: string, body: object) => new Request("https://internal/admin/managed/" + action, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

function setup(state: DurableObjectState) {
  const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
  const store = new ManagedStore(state.storage.sql);
  const io = runtime as unknown as {
    deliver(): Promise<void>;
    ensureWecom(): Promise<void>;
    frame(value: {cmd: string; body: Record<string, unknown>}): Promise<unknown>;
    socket(): Promise<unknown>;
    closeMuse(): void;
    outbox: OutboxRelay;
    rpc: OwnedRpc;
  };
  const set = (channel: string, cfg: object = config(channel)) =>
    store.sql.exec("INSERT OR REPLACE INTO config VALUES (?,?)", channel, JSON.stringify(cfg));
  return { runtime, io, store, set };
}

it("revokes implicit private and group targets after the sender leaves the whitelist", async () => {
  await runInDurableObject(env.MOBILE.getByName("revoked-targets"), async (_, state) => {
    const { runtime, set, store } = setup(state);
    const send = vi.fn(async () => Response.json({ ret: 0 }));
    vi.stubGlobal("fetch", send);
    for (const ch of ["weixin", "wecom"] as const) {
      set(ch);
      const msg = input("old", ch);
      if (ch === "wecom") { msg.group = true; msg.chat = "team"; }
      const task = store.ingest(msg)!;
      store.complete(task, "old");
      store.sql.exec("UPDATE outbound SET state='delivered'");
      expect((await runtime.fetch(post(ch, config(ch, "bob")))).status).toBe(200);
    }
    const push = (body: object) => runtime.fetch(post("push", { text: "test", ...body }));
    expect((await push({ channel: "weixin" })).status).toBe(409);
    expect((await push({ channel: "weixin", chat: "alice" })).status).toBe(403);
    expect((await push({ channel: "wecom", group: true, chat: "team" })).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    const pending = store.ingest(input("push:pending"))!;
    store.complete(pending, "blocked");
    await (runtime as unknown as {deliver(): Promise<void>}).deliver();
    expect(store.sql.exec("SELECT state FROM outbound WHERE task_id=?", pending.id).one().state).toBe("cancelled");
    expect(send).not.toHaveBeenCalled();
  });
});

it("uses the latest actual inbound context, even beyond 50 other chats, and ignores synthetic replies", async () => {
  await runInDurableObject(env.MOBILE.getByName("route-index"), async (_, state) => {
    const { runtime, store, set } = setup(state);
    set("weixin");
    const first = store.ingest(input("original"))!;
    store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,last_checked)
      VALUES('old',?,0,?,1,?)`, first.conversation, first.route, Date.now());
    store.ingest({ ...input("fresh"), text: "/ping" });
    for (let i = 0; i < 60; i++) store.ingest(input("other-" + i, "weixin", "user-" + i));
    store.ingest(input("native:old:answer"));
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, options: RequestInit) => {
      sent.push(JSON.parse(String(options.body)).msg.context_token);
      return Response.json({ ret: 0 });
    });
    const response = await runtime.fetch(post("push", { text: "notification", chat: "alice" }));
    expect(await response.json()).toMatchObject({ chat: "alice", delivery_state: "delivered" });
    expect(sent).toEqual(["ctx-fresh"]);
  });
});

it("does not replay ambiguous WeChat responses through a bound WeCom recipient", async () => {
  await runInDurableObject(env.MOBILE.getByName("ambiguous-reply"), async (_, state) => {
    const { runtime, store, set, io } = setup(state);
    set("weixin", { ...config("weixin"), wecomFallbacks: [{ weixinChat: "alice", wecomAccount: "wecom", wecomChat: "bob" }] });
    set("wecom", config("wecom", "bob"));
    store.ingest(input("first"));
    const connect = vi.spyOn(io, "ensureWecom").mockResolvedValue();
    for (const response of [{ message_id: "12345", extra: 1 }, { ret: "bad" }, [], null]) {
      vi.stubGlobal("fetch", async () => Response.json(response));
      const result = await runtime.fetch(post("push", { text: "test", channel: "weixin" }));
      expect(result.status).toBe(502);
      expect(await result.json()).toMatchObject({ delivery_state: "unknown" });
    }
    expect(connect).not.toHaveBeenCalled();
    expect(store.sql.exec("SELECT COUNT(*) n FROM outbound").one().n).toBe(4);
  });
});

it("backs off one failed WeCom connection while delivering the later WeChat task", async () => {
  await runInDurableObject(env.MOBILE.getByName("fair-delivery"), async (_, state) => {
    const { store, set, io } = setup(state);
    set("weixin"); set("wecom");
    for (let i = 0; i <= 10; i++) store.complete(store.ingest(input("m" + i, i < 10 ? "wecom" : "weixin"))!, "hello");
    const connect = vi.spyOn(io, "ensureWecom").mockRejectedValue(new Error("offline"));
    const send = vi.fn(async () => Response.json({ ret: 0 }));
    vi.stubGlobal("fetch", send);
    await io.deliver(); await io.deliver(); await io.deliver();
    expect(connect).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(store.sql.exec("SELECT state FROM outbound WHERE id=11").one().state).toBe("delivered");
    store.set("wecom-retry-at", 0);
    connect.mockResolvedValue();
    vi.spyOn(io, "frame").mockResolvedValue({ errcode: 0 });
    await io.deliver(); await io.deliver();
    expect(store.sql.exec("SELECT count(*) n FROM outbound WHERE state='delivered'").one().n).toBe(11);
  });
});

it("rejects shifted or missing Outbox ranges without advancing and accepts concurrent file growth", async () => {
  await runInDurableObject(env.MOBILE.getByName("outbox-range-check"), async (_, state) => {
    const { store } = setup(state);
    const line = (content: string) => new TextEncoder().encode(JSON.stringify({ mode: "send", content }) + "\n");
    const old = line("old"), added = line("new"), n = old.length;
    let size = n, range = "";
    const client = {
      call: async () => ({ entries: [{ path: outboxPath("wecom"), kind: "file", size }] }),
      raw: async () => ({ status: 206, body: range.startsWith("bytes 0") ? old : added,
        headers: new Headers(range ? { "Content-Range": range } : {}) }),
    } as unknown as MuseRpc;
    const relay = new OutboxRelay(store, op => op(client, owner), op => state.storage.transactionSync(op), () => null);
    const configs = { wecom: config("wecom") };
    await relay.sync(configs);
    size = 2 * n;
    for (range of ["", `bytes 0-${n - 1}/${size}`]) {
      expect(await relay.sync(configs)).toBe(0);
      expect(relay.status("wecom")).toBe("range_mismatch");
      expect(relay.offset("wecom")).toBe(n);
    }
    range = `bytes ${n}-${size - 1}/${size + 10}`;
    expect(await relay.sync(configs)).toBe(1);
    expect(store.sql.exec("SELECT text FROM outbound").one().text).toBe("new");
  });
});

it("reuses one verified live Outbox connection until credentials are invalidated", async () => {
  await runInDurableObject(env.MOBILE.getByName("outbox-cache-check"), async (_, state) => {
    const { io } = setup(state);
    const socket = vi.spyOn(io, "socket").mockImplementation(async () => ({
      owner, client: { call: async () => ({ entries: [] }), alive: true, close: vi.fn() },
    }));
    const sync = () => io.outbox.sync({ wecom: config("wecom") });
    await sync(); await sync(); await sync();
    expect(socket).toHaveBeenCalledOnce();
    io.closeMuse();
    await sync();
    expect(socket).toHaveBeenCalledTimes(2);
  });
});

it("only sends a validated admin attachment from the recipient's current pinned session", async () => {
  await runInDurableObject(env.MOBILE.getByName("admin-files-check"), async (_, state) => {
    const { runtime, store, io, set } = setup(state);
    set("wecom");
    const msg = store.ingest(input("source", "wecom"))!;
    const file = { id: "upload", channel: "wecom", text: "[[FILE:workspace/result.txt]]" };
    const submit = (args: object) => runtime.fetch(post("push", { ...file, ...args }));
    expect((await submit({})).status).toBe(400);
    expect((await submit({ chat: "alice" })).status).toBe(409);
    for (const path of ["workspace/../bad", "workspace/%2e%2e/bad", "workspace/secret.txt"]) {
      expect((await submit({ chat: "alice", text: "[[FILE:" + path + "]]" })).status).toBe(400);
    }
    store.sql.exec(`INSERT INTO native_sessions(session,conversation,generation,route,cursor,muse_account,muse_vm)
      VALUES ('s',?,0,?,0,?,?)`, msg.conversation, msg.route, owner.account, owner.vm);
    vi.spyOn(io, "ensureWecom").mockResolvedValue();
    const frame = vi.spyOn(io, "frame").mockResolvedValue({ errcode: 0, body: { upload_id: "u", media_id: "m" } });
    const rpc = vi.spyOn(io, "rpc").mockImplementation(async (op, target) => {
      expect(target).toEqual(owner);
      return op({ call: async () => ({ kind: "file", size: 1 }),
        raw: async () => ({ status: 200, body: Uint8Array.of(65) }) } as unknown as MuseRpc, owner);
    });
    const result = await submit({ chat: "alice" });
    expect(await result.json()).toMatchObject({ chat: "alice", delivery_state: "delivered" });
    expect(rpc).toHaveBeenCalledOnce();
    expect(frame.mock.calls.filter(([f]) => f.cmd === "aibot_send_msg").map(([f]) => f.body))
      .toEqual([expect.objectContaining({ chatid: "alice", file: { media_id: "m" } })]);
    store.sql.exec("UPDATE conversations SET generation=generation+1");
    expect((await submit({ id: "other", chat: "alice" })).status).toBe(409);
    expect(await (await submit({ chat: "alice" })).json()).toMatchObject({ deduplicated: true });
    expect(rpc).toHaveBeenCalledOnce();
  });
});

it("backfills recent routes from valid inbound history without treating synthetic deliveries as inputs", async () => {
  await runInDurableObject(env.MOBILE.getByName("route-migration"), async (_, state) => {
    const { sql } = state.storage;
    sql.exec("DELETE FROM metadata WHERE key='inbound-routes-v1'");
    for (const [id, route] of [
      ["old", input("old")], ["recent", input("recent")], ["native:reply", input("synthetic")],
      ["missing-sender", { channel: "wecom", group: false, account: "bot", chat: "alice" }],
    ]) {
      sql.exec("INSERT INTO tasks(message_id,route,conversation,generation,text,state,created_at) VALUES(?,?,'c',0,'','succeeded',0)",
        id, JSON.stringify(route));
    }
    new ManagedStore(sql);
    expect(sql.exec("SELECT t.message_id FROM inbound_routes r JOIN tasks t ON t.id=r.task_id").toArray())
      .toEqual([{ message_id: "recent" }]);
  });
});
