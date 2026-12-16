import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import type { MuseRpc } from "../src/noise";
import { OutboxRelay, outboxPath } from "../src/managed/outbox";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import { wecomFallbackTarget, type Channel, type Incoming } from "../src/managed/protocol";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const fixtureConfig = (account: string, enabled = true) => ({ account, enabled, secret: "fixture-only", allowedSenders: ["fixture-user"] });
const route = (id: string, channel: Channel, account: string): Incoming => ({
  id, channel, account, chat: "fixture-user", sender: "fixture-user", group: false, text: "fixture", context: "fixture-context",
});
const request = (path: string, body: unknown) => new Request("https://internal" + path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});
function outbound(store: ManagedStore, msg: Incoming) {
  const task = store.ingest(msg)!;
  store.complete(task, "fixture");
  return task;
}

it("delivers an enabled channel's pending text behind a full batch for a disabled channel", async () => {
  await runInDurableObject(env.MOBILE.getByName("fix-queue-routing"), async (_instance, state) => {
    const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
    const store = new ManagedStore(state.storage.sql);
    state.storage.sql.exec("INSERT INTO config VALUES ('weixin',?),('wecom',?)", JSON.stringify(fixtureConfig("wx", false)), JSON.stringify(fixtureConfig("wc")));
    for (let i = 0; i < 10; i++) outbound(store, route("old-" + i, "weixin", "wx"));
    const next = outbound(store, route("current", "wecom", "wc"));
    const io = runtime as unknown as { deliver: () => Promise<void>; ensureWecom: () => Promise<void>; frame: () => Promise<unknown> };
    vi.spyOn(io, "ensureWecom").mockResolvedValue(undefined);
    const send = vi.spyOn(io, "frame").mockResolvedValue({ errcode: 0 });
    await io.deliver();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.sql.exec<{state: string}>("SELECT state FROM outbound WHERE task_id=?", next.id).one().state).toBe("delivered");
    expect(store.sql.exec<{count: number}>("SELECT COUNT(*) count FROM outbound WHERE state='pending'").one().count).toBe(10);
  });
});

it("returns the original receipt when a push is retried after channel preference changes", async () => {
  await runInDurableObject(env.MOBILE.getByName("fix-push-id-routing"), async (_instance, state) => {
    const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
    const store = new ManagedStore(state.storage.sql);
    state.storage.sql.exec("INSERT INTO config VALUES ('weixin',?),('wecom',?)", JSON.stringify(fixtureConfig("wx")), JSON.stringify(fixtureConfig("wc", false)));
    store.ingest(route("prior", "weixin", "wx"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ret: 0 })));
    const io = runtime as unknown as { ensureWecom: () => Promise<void>; frame: () => Promise<unknown> };
    vi.spyOn(io, "ensureWecom").mockResolvedValue(undefined);
    const send = vi.spyOn(io, "frame").mockResolvedValue({ errcode: 0 });
    const body = { id: "job-1", channel: "auto", text: "fixture only" };
    const first = await runtime.fetch(request("/managed/push", body));
    expect(first.status).toBe(200);
    const original = await first.json() as { task_id: number };
    state.storage.sql.exec("UPDATE config SET value=? WHERE channel='weixin'", JSON.stringify(fixtureConfig("wx", false)));
    state.storage.sql.exec("UPDATE config SET value=? WHERE channel='wecom'", JSON.stringify(fixtureConfig("wc")));
    const retry = await runtime.fetch(request("/managed/push", body));
    expect(await retry.json()).toMatchObject({ channel: "weixin", deduplicated: true, task_id: original.task_id });
    const conflict = await runtime.fetch(request("/managed/push", { ...body, text: "different intent" }));
    expect(conflict.status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  });
});

it("does not treat text confirmation as delivery of an unconfirmed fixture attachment", async () => {
  await runInDurableObject(env.MOBILE.getByName("fix-text-receipt-media"), async (instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    const task = outbound(store, route("receipt", "weixin", "wx"));
    store.sql.exec("UPDATE outbound SET state='unknown' WHERE task_id=?", task.id);
    store.setOutboundFiles(task.id, ["workspace/output/public-sample.txt"], { account: "primary-account", vm: "fixture-vm" });
    const result = await instance.fetch(request("/admin/managed/confirm-delivery", {
      received: true, task_id: task.id, message_id: task.message_id,
    }));
    expect(result.status).toBe(409);
    expect(store.sql.exec<{state: string}>("SELECT state FROM outbound WHERE task_id=?", task.id).one().state).toBe("unknown");
  });
});

it("reports an ignored Range without losing the persisted offset, and recovers", async () => {
  await runInDurableObject(env.MOBILE.getByName("fix-outbox-ignored-range"), async (_instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    const owner = { account: "primary-account", vm: "fixture-vm" };
    let data = new TextEncoder().encode('{"id":"old","mode":"send","content":"old"}\n');
    let honorsRange = false;
    const path = outboxPath("wecom");
    const client = {
      call: async () => ({ entries: [{ kind: "file", path, size: data.length }] }),
      raw: async (_path: string, _service: number, _method: string, headers: Record<string, string>) => {
        const offset = Number(/bytes=(\d+)-/.exec(headers.range)?.[1]);
        return honorsRange ? { status: 206, headers: new Headers({ "Content-Range": `bytes ${offset}-${data.length-1}/${data.length}` }), body: data.slice(offset) } : { status: 200, body: data };
      },
    } as unknown as MuseRpc;
    const relay = new OutboxRelay(store, (op) => op(client, owner), (op) => state.storage.transactionSync(op), () => null);
    const configs = { wecom: fixtureConfig("wc") };
    expect(await relay.sync(configs)).toBe(0);
    const saved = data.length;
    data = new TextEncoder().encode(new TextDecoder().decode(data) + '{"id":"new","mode":"send","content":"new"}\n');
    expect(await relay.sync(configs)).toBe(0);
    expect(relay.offset("wecom")).toBe(saved);
    expect(relay.status("wecom")).toBe("range_unsupported");
    honorsRange = true;
    expect(await relay.sync(configs)).toBe(1);
    expect(relay.status("wecom")).toBe("ready");
  });
});

it("uses the explicit administrative binding for the same fixture recipient", () => {
  const from = { ...fixtureConfig("wx"), allowedSenders: ["one-wechat"], wecomFallbacks: [
    { weixinChat: "one-wechat", wecomAccount: "wc", wecomChat: "one-wecom" },
  ] };
  const to = { ...fixtureConfig("wc"), allowedSenders: ["another-wecom", "one-wecom"] };
  expect(wecomFallbackTarget(from, to, { account: "wx", chat: "one-wechat" })).toBe("one-wecom");
});

it("resolves an explicit private recipient only in their configured channel namespace", async () => {
  await runInDurableObject(env.MOBILE.getByName("fix-push-private-namespace"), async (_instance, state) => {
    const runtime = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" });
    const store = new ManagedStore(state.storage.sql);
    state.storage.sql.exec("INSERT INTO config VALUES ('weixin',?),('wecom',?)",
      JSON.stringify(fixtureConfig("wx")), JSON.stringify({ ...fixtureConfig("wc"), allowedSenders: ["fixture-wecom"] }));
    store.ingest(route("prior", "weixin", "wx"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ret: 0 })));
    const res = await runtime.fetch(request("/managed/push", { id: "addressed", channel: "auto", chat: "fixture-user", text: "public fixture" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ channel: "weixin", delivery_state: "delivered" });
    expect(store.sql.exec<{route: string}>("SELECT route FROM outbound").one().route).toContain('"chat":"fixture-user"');
  });
});
