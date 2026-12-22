import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { OutboxRelay, outboxPath } from "../src/managed/outbox";
import { MuseOwnerUnavailable, type OwnedRpc } from "../src/managed/muse-owner";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import type { Incoming } from "../src/managed/protocol";
import type { MuseRpc } from "../src/noise";

it("does not replay unchanged outbox rows after connecting to a smaller VM", async () => {
  await runInDurableObject(env.MOBILE.getByName("codegraph-outbox-repro"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const row = (id: string) => JSON.stringify({ id, mode: "send", chatid: "alice", content: id }) + "\n";
    const original = row("historical-A") + row("historical-B");
    const other = row("historical-X");
    let current = original;
    const client = {
      call: async () => ({
        entries: [{ kind: "file", path: outboxPath("wecom"), size: new TextEncoder().encode(current).length }],
      }),
      raw: async (_path: string, _service: number, _method: string, headers: Record<string, string>) => {
        const match = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!;
        return { status: 206, headers: new Headers({ "Content-Range": `bytes ${match[1]}-${match[2]}/${current.length}` }), body: new TextEncoder().encode(current).slice(Number(match[1]), Number(match[2]) + 1) };
      },
    } as unknown as MuseRpc;
    const relay = new OutboxRelay(store, op => op(client, { account: "primary-account", vm: current === other ? "vm-b" : "vm-a" }), op => state.storage.transactionSync(op), () => null);
    const cfg = { wecom: { enabled: true, account: "bot", allowedSenders: ["alice"], secret: "test" } };
    expect(await relay.sync(cfg)).toBe(0);
    current = other;
    expect(await relay.sync(cfg)).toBe(0);
    expect(relay.status("wecom")).toBe("muse_owner_mismatch");
    current = original;
    expect(await relay.sync(cfg)).toBe(0);
    expect(store.sql.exec("SELECT text FROM outbound").toArray()).toHaveLength(0);
    current += row("new");
    expect(await relay.sync(cfg)).toBe(1);
    expect(store.sql.exec("SELECT text FROM outbound").toArray()).toEqual([{ text: "new" }]);
  });
});

it("pauses an unaudited legacy offset and adopts only a complete boundary on the expected VM", async () => {
  await runInDurableObject(env.MOBILE.getByName("outbox-adopt-offset"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const owner = { account: "primary-account", vm: "vm-primary" };
    const old = '{"id":"old","mode":"send","content":"old"}\n';
    const next = '{"id":"new","mode":"send_file","file_path":"workspace/new.txt","content":"new"}\n';
    const file = new TextEncoder().encode(old + next);
    const rpc: OwnedRpc = (op, target) => {
      if (target && "vm" in target && target.vm !== owner.vm) throw new MuseOwnerUnavailable("muse_owner_mismatch");
      return op({
        call: async () => ({ entries: [{ kind: "file", path: outboxPath("wecom"), size: file.length }] }),
        raw: async (_path: string, _service: number, _method: string, headers: Record<string, string>) => {
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!;
          return { status: 206, headers: new Headers({ "Content-Range": `bytes ${start}-${end}/${file.length}` }), body: file.slice(Number(start), Number(end) + 1) };
        },
      } as unknown as MuseRpc, owner);
    };
    const relay = new OutboxRelay(store, rpc, op => state.storage.transactionSync(op), () => null);
    const cfg = { wecom: { enabled: true, account: "bot", allowedSenders: ["alice"], secret: "test" } };
    store.set("outbox_offset:wecom", old.length);
    const inspection = await relay.inspect();
    expect(inspection.vm_id).toBe(owner.vm);
    expect(inspection.channels.wecom).toMatchObject({ expected_offset: old.length, size: file.length, state: "legacy_offset_unverified" });
    expect(await relay.sync(cfg)).toBe(0);
    expect(relay.status("wecom")).toBe("legacy_offset_unverified");
    await expect(relay.adopt("wecom", old.length, old.length, "wrong-vm", [])).rejects.toThrow("muse_owner_mismatch");
    expect(await relay.adopt("wecom", old.length, old.length - 1, owner.vm, [])).toBe(false);
    expect(await relay.adopt("wecom", 0, old.length, owner.vm, [])).toBe(false);
    expect(await relay.adopt("wecom", old.length, old.length, owner.vm, [])).toBe(true);
    expect(await relay.sync(cfg)).toBe(1);
    expect(await relay.sync(cfg)).toBe(0);
    const outbound = store.sql.exec<{ task_id: number; text: string }>("SELECT task_id,text FROM outbound").one();
    expect(outbound.text).toBe("new");
    expect(store.get("outbound-owner:" + outbound.task_id)).toEqual(owner);
    expect(relay.offset("wecom")).toBe(file.length);

    const queueLegacy = (id: string) => {
      const task = store.ingest({ id, channel: "wecom", account: "bot", chat: "alice", sender: "alice",
        group: false, text: "", context: "" })!;
      store.complete(task, "");
      store.set("outbound-files:" + task.id, ["workspace/legacy.txt"]);
      return task.id;
    };
    const legacyTasks = Array.from({ length: 101 }, (_, i) => queueLegacy("outbox:wecom:legacy-" + i));
    const unrelated = queueLegacy("outbox:wx-fallback:legacy");
    expect(await relay.adopt("wecom", file.length, old.length, owner.vm, legacyTasks.slice(0, 1))).toBe(false);
    expect(await relay.adopt("wecom", file.length, file.length, owner.vm, [legacyTasks[0], unrelated])).toBe(false);
    expect(store.get("outbound-owner:" + legacyTasks[0])).toBeNull();
    expect(await relay.adopt("wecom", file.length, file.length, owner.vm, legacyTasks.slice(0, 100))).toBe(true);
    expect(await relay.adopt("wecom", file.length, file.length, owner.vm, legacyTasks.slice(100))).toBe(true);
    expect(await relay.adopt("wecom", file.length, file.length, owner.vm, legacyTasks.slice(100))).toBe(true);
    expect(legacyTasks.every((id) => store.get<{ vm: string }>("outbound-owner:" + id)?.vm === owner.vm)).toBe(true);
    expect(store.get("outbound-owner:" + unrelated)).toBeNull();
    expect(relay.offset("wecom")).toBe(file.length);
  });
});

it("resumes the primary outbox in a new channel runtime and records both gateway receipts once", async () => {
  await runInDurableObject(env.MOBILE.getByName("outbox-source-runtime-restart"), async (_, state) => {
    const owner = { account: "primary-account", vm: "vm-primary" };
    const files = { [outboxPath("weixin")]: "", [outboxPath("wecom")]: "" };
    const store = new ManagedStore(state.storage.sql);
    for (const channel of ["weixin", "wecom"] as const) {
      store.sql.exec("INSERT INTO config VALUES (?,?)", channel,
        JSON.stringify({ enabled: true, account: channel, allowedSenders: ["alice"], secret: "test" }));
    }
    const input = store.ingest({
      id: "wx-context", channel: "weixin", account: "weixin", chat: "alice", sender: "alice",
      group: false, text: "old", context: "context",
    })!;
    store.sql.exec("UPDATE tasks SET state='submitted' WHERE id=?", input.id);
    const send = vi.fn(async (_route: Incoming, _config: unknown, _id: string, _text: string) => {});
    const client = {
      call: async (_path: string, _service: number, _method: string, body: { paths: string[] }) => ({
        entries: body.paths.map(path => ({ path, kind: "file", size: new TextEncoder().encode(files[path]).length })),
      }),
      raw: async (path: string, _service: number, _method: string, headers: Record<string, string>) => {
        const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.range)!;
        const data = new TextEncoder().encode(files[path.slice("/media/raw/".length)]);
        return { status: 206, headers: new Headers({ "Content-Range": `bytes ${start}-${end}/${data.length}` }), body: data.slice(Number(start), Number(end) + 1) };
      },
    } as unknown as MuseRpc;
    function runtime() {
      const channel = new ManagedChannels(state, { ...env, MANAGED_CHANNELS_ENABLED: "true" }) as unknown as {
        pump: (full: boolean) => Promise<void>;
        rpc: OwnedRpc;
        ensureWecom: () => Promise<void>;
        sendTextBubble: typeof send;
      };
      channel.rpc = (op, target) => {
        expect(target?.account).toBe(owner.account);
        return op(client, owner);
      };
      channel.ensureWecom = async () => {};
      channel.sendTextBubble = send;
      return channel;
    }
    await runtime().pump(true);
    files[outboxPath("weixin")] = '{"id":"wx-marker","mode":"send","content":"wx marker"}\n';
    files[outboxPath("wecom")] = '{"id":"wc-marker","mode":"send","content":"wc marker"}\n';
    await runtime().pump(true);
    await runtime().pump(true);
    expect(send.mock.calls.map(([route, , , text]) => [route.channel, text])).toEqual([
      ["weixin", "wx marker"], ["wecom", "wc marker"],
    ]);
    expect(store.sql.exec("SELECT state FROM outbound ORDER BY id").toArray()).toEqual([
      { state: "delivered" }, { state: "delivered" },
    ]);
    await state.storage.deleteAlarm();
  });
});

it("limits repeated Gadget file denials without moving the cursor or delaying a reconnected Cookie", async () => {
  await runInDurableObject(env.MOBILE.getByName("outbox-gadget-denied"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    const cfg = { weixin: { enabled: true, account: "bot", allowedSenders: ["alice"], secret: "test" } };
    const owner = { account: "primary-account", vm: "vm" };
    let now = Date.now(), denied = false;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const call = vi.fn(async () => {
      if (denied) throw new Error("rpc_http_403");
      return { entries: [{ path: outboxPath("weixin"), kind: "file", size: 42 }] };
    });
    const relay = new OutboxRelay(store, op => op({ call } as unknown as MuseRpc, owner, denied ? "gadget" : "cookie"),
      op => state.storage.transactionSync(op), () => null);
    try {
      await relay.sync(cfg);
      denied = true;
      for (let i = 0; i < 8; i++) {
        await relay.sync(cfg);
        now += 15_000;
      }
      expect(call).toHaveBeenCalledTimes(2);
      expect(relay.offset("weixin")).toBe(42);
      expect(relay.status("weixin")).toBe("rpc_http_403");
      await relay.sync(cfg);
      expect(call).toHaveBeenCalledTimes(3);
      denied = false;
      relay.resetRetry();
      await relay.sync(cfg);
      expect(relay.status("weixin")).toBe("ready");
      expect(relay.offset("weixin")).toBe(42);
    } finally { clock.mockRestore(); }
  });
});
