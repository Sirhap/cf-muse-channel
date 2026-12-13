import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { readSandboxFile } from "../src/managed/media";
import { NativeConversations } from "../src/managed/native";
import type { Incoming } from "../src/managed/protocol";
import { ManagedStore } from "../src/managed/store";
import type { MuseRpc } from "../src/noise";

const incoming = (id: string, text: string): Incoming => ({
  id, text, channel: "weixin", account: "fixture", chat: "owner", sender: "owner", group: false, context: "fixture",
});

it("ends a timed-out cancellation without claiming it succeeded or replaying it", async () => {
  await runInDurableObject(env.MOBILE.getByName("stop-timeout-regression"), async (_instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    const owner = { account: "primary-account", vm: "fixture-vm" };
    const call = vi.fn(async (path: string) => {
      if (path === "/session/start") return { session_id: "session" };
      if (path === "/chat/cancel") throw new Error("noise_read_timeout");
      return { chat_events: [], has_more: false };
    });
    const client = { call, open: vi.fn(async () => 1) } as unknown as MuseRpc;
    const native = new NativeConversations(store, (op) => op(client, owner),
      (op) => state.storage.transactionSync(op), () => {}, async () => [owner.account]);
    await native.forward(store.ingest(incoming("first", "test text"))!);
    const stop = store.ingest(incoming("stop", "/stop"))!;
    await native.forward(stop);
    await native.recoverLegacy();
    expect(store.task(stop.id).state).toBe("failed");
    expect(store.task(stop.id).result).toContain("无法确认");
    expect(call.mock.calls.filter(([path]) => path === "/chat/cancel")).toHaveLength(1);
    expect(store.sql.exec<{ text: string }>("SELECT text FROM outbound WHERE task_id=?", stop.id).one().text)
      .toBe(store.task(stop.id).result);
  });
});

it("settles an interrupted legacy /stop without changing an ordinary unknown submission", async () => {
  await runInDurableObject(env.MOBILE.getByName("stop-restart-regression"), async (_instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    const owner = { account: "primary-account", vm: "fixture-vm" };
    const call = vi.fn(async (path: string) => {
      if (path === "/session/start") return { session_id: "session" };
      return { chat_events: [], has_more: false };
    });
    const client = { call, open: vi.fn(async () => 1) } as unknown as MuseRpc;
    const native = new NativeConversations(store, (op) => op(client, owner),
      (op) => state.storage.transactionSync(op), () => {}, async () => [owner.account]);
    const ordinary = store.ingest(incoming("ordinary", "test text"))!;
    await native.forward(ordinary);
    const stop = store.ingest(incoming("stop", " /stop "))!;
    // Simulate state after the Durable Object's ordinary restart recovery.
    state.storage.sql.exec("UPDATE tasks SET state='unknown',session='session' WHERE id IN (?,?)", ordinary.id, stop.id);
    await native.recoverLegacy();
    await native.recoverLegacy();
    expect(store.task(ordinary.id).state).toBe("unknown");
    expect(store.task(stop.id).state).toBe("failed");
    expect(store.sql.exec("SELECT id FROM outbound WHERE task_id=?", stop.id).toArray()).toHaveLength(1);
    expect(call.mock.calls.filter(([path]) => path === "/chat/cancel")).toHaveLength(0);
  });
});

const CHUNK = 512 * 1024;
function fileRpc(responses: { status: number; body: Uint8Array; headers: Headers }[], size: number) {
  const raw = vi.fn(async () => {
    const response = responses.shift();
    if (!response) throw new Error("unexpected_request");
    return response;
  });
  const client = { call: async () => ({ kind: "file", size }), raw } as unknown as MuseRpc;
  return { rpc: <T>(op: (value: MuseRpc) => Promise<T>) => op(client), raw };
}

function splitSample() {
  const bytes = new Uint8Array(CHUNK + 2).fill(3);
  bytes.set([11, 12], CHUNK);
  const first = { status: 206, body: bytes.subarray(0, CHUNK), headers: new Headers({
    "content-range": "bytes 0-" + (CHUNK - 1) + "/" + bytes.length,
  }) };
  return { bytes, first };
}

it("does not concatenate a whole-file response at a nonzero offset", async () => {
  const { bytes, first } = splitSample();
  const { rpc } = fileRpc([first, { status: 200, body: bytes, headers: new Headers() }], bytes.length);
  const result = await readSandboxFile(rpc, "workspace/sample.txt").then(() => "fulfilled", String);
  expect(result).toContain("sandbox_read_range_mismatch");
});

it("rejects a partial response with the correct length but wrong Content-Range", async () => {
  const { rpc } = fileRpc([{ status: 206, body: new Uint8Array([1, 2, 3]),
    headers: new Headers({ "content-range": "bytes 1-3/4" }) }], 3);
  await expect(readSandboxFile(rpc, "workspace/sample.txt")).rejects.toThrow("sandbox_read_range_mismatch");
});

it("rejects a 206 without a verifiable range and accepts exact non-overlapping ranges", async () => {
  const unchecked = fileRpc([{ status: 206, body: new Uint8Array([1, 2, 3]), headers: new Headers() }], 3);
  await expect(readSandboxFile(unchecked.rpc, "workspace/sample.txt")).rejects.toThrow("sandbox_read_range_mismatch");
  const { bytes, first } = splitSample();
  const { rpc, raw } = fileRpc([first, { status: 206, body: bytes.subarray(CHUNK), headers: new Headers({
    "Content-Range": "bytes " + CHUNK + "-" + (bytes.length - 1) + "/" + bytes.length,
  }) }], bytes.length);
  const result = await readSandboxFile(rpc, "workspace/sample.txt");
  expect(result.fileName).toBe("sample.txt");
  expect(result.bytes.length).toBe(bytes.length);
  expect(result.bytes.every((value, index) => value === bytes[index])).toBe(true);
  expect(raw).toHaveBeenCalledTimes(2);
});

it("accepts a whole first response only when it matches the stat size", async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const { rpc } = fileRpc([{ status: 200, body: bytes, headers: new Headers() }], bytes.length);
  await expect(readSandboxFile(rpc, "workspace/sample.txt")).resolves.toEqual({ fileName: "sample.txt", bytes });
});
