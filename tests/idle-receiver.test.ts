import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { ManagedChannels } from "../src/managed/runtime";
import { ManagedStore } from "../src/managed/store";
import { RECEIVER_PATH, scheduledReceiver } from "../src/managed/idle";
import { PRIMARY_ACCOUNT_ID, MUSE_ACCOUNT_HEADER, MUSE_VM_HEADER } from "../src/managed/muse-owner";
import { APPROVAL_EVENTS_HEADER } from "../src/approval-policy";
import { MuseRpc } from "../src/noise";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const config = { enabled: true, account: "bot", allowedSenders: ["alice"], secret: "fixture" };
const options = { ...env, MANAGED_CHANNELS_ENABLED: "true", WEIXIN_WORKER_RECEIVER: "true",
  AUTO_APPROVAL_ENABLED: "true", AUTO_APPROVAL_EVENTS_ENABLED: "true" };

it("only releases an idle primary after the same VM has a live approval snapshot", async () => {
  await runInDurableObject(env.MOBILE.getByName("channels"), async (_, state) => {
    const store = new ManagedStore(state.storage.sql);
    store.sql.exec("INSERT INTO config VALUES ('weixin',?)", JSON.stringify(config));
    const resume = vi.fn(async () => {});
    const runtime = new ManagedChannels(state, { ...options, CREDENTIALS: { getByName: () => ({
      resumeApprovalPolling: resume,
    }) } } as unknown as Env);
    const response = await runtime.fetch(new Request("https://internal" + RECEIVER_PATH, { headers: { Upgrade: "websocket" } }));
    expect(response.status).toBe(101);
    const id = response.headers.get("X-Receiver")!;
    const peer = response.webSocket!;
    peer.accept();
    const close = vi.fn();
    const harness = runtime as unknown as { muse: Map<string,unknown>; releaseIdleMuse(): void; rpcInFlight: number };
    harness.muse.set("local", { owner: {account: PRIMARY_ACCOUNT_ID, vm: "vm"}, client: { alive: true, close } });
    harness.releaseIdleMuse();
    expect(close).not.toHaveBeenCalled();
    expect(runtime.receiverSnapshot(id, "wrong")).toBe(true);
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
    harness.rpcInFlight++;
    runtime.receiverSnapshot(id, "vm");
    expect(close).not.toHaveBeenCalled();
    harness.rpcInFlight--;
    store.ingest({id:"work", sender:"alice", chat:"alice", account:"bot", context:"ctx", text:"hello", channel:"weixin", group:false});
    harness.releaseIdleMuse();
    expect(close).not.toHaveBeenCalled();
    store.sql.exec("UPDATE tasks SET state='succeeded'");
    harness.releaseIdleMuse();
    expect(close).toHaveBeenCalledOnce();
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(true);
    expect(runtime.receiverSnapshot("another", undefined)).toBe(false);
    runtime.receiverSnapshot(id, undefined);
    expect(resume).toHaveBeenCalledWith(PRIMARY_ACCOUNT_ID);
    expect(runtime.primaryApprovalSubscriptionReady()).toBe(false);
    peer.close();
    await state.storage.deleteAlarm();
  });
});

it("the scheduled subscriber signals new snapshots once and never claims an invalid snapshot", async () => {
  const checkApprovalEvent = vi.fn(async () => {});
  const receiverSnapshot = vi.fn(async () => true);
  const [control, server] = Object.values(new WebSocketPair());
  server.accept();
  const [socket, peer] = Object.values(new WebSocketPair());
  peer.accept();
  const channels = { fetch: async () => new Response(null, { status: 101, webSocket: control, headers: { "X-Receiver": "lease" } }),
    receiverSnapshot };
  const creds = { fetch: async () => new Response(null, { status: 101, webSocket: socket, headers: {
    [MUSE_ACCOUNT_HEADER]: PRIMARY_ACCOUNT_ID, [MUSE_VM_HEADER]: "vm", [APPROVAL_EVENTS_HEADER]: "1",
  }}), checkApprovalEvent };
  const done = Promise.withResolvers<void>();
  vi.spyOn(MuseRpc, "connect").mockImplementation(async ws => {
    ws.accept();
    return { close() { ws.close(); }, subscribe: async (_path: string, _body: unknown, emit: (e: unknown) => void) => {
      for (const ids of [[], ["a"], ["a"], [""]]) emit({event:"approvals.snapshot",
        payload:{pending_approvals:ids.map(approval_id=>({approval_id}))}});
      done.resolve();
      await new Promise(resolve => ws.addEventListener("close", resolve));
    } } as unknown as MuseRpc;
  });
  const run = scheduledReceiver({ ...options, MOBILE: { getByName: () => channels },
    CREDENTIALS: { getByName: () => creds } } as unknown as Env);
  await done.promise;
  await vi.waitFor(() => expect(receiverSnapshot).toHaveBeenCalledWith("lease", undefined));
  expect(checkApprovalEvent).toHaveBeenCalledExactlyOnceWith(PRIMARY_ACCOUNT_ID);
  expect(receiverSnapshot).toHaveBeenCalledWith("lease", "vm");
  server.close();
  peer.close();
  await run;
});

it("shares one minute trigger with the five-minute watchdog without renewing Cookies", async () => {
  const { default: worker } = await import("../src/index");
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  const list = vi.fn(async () => []);
  const renewDueGadgets = vi.fn(async () => true);
  const scheduledRenewal = vi.fn();
  const bindings = { ...options,
    MOBILE: { getByName: () => ({ fetch, ensurePrimaryAlarmAndListBots: list }) },
    CREDENTIALS: { getByName: () => ({ renewDueGadgets, scheduledRenewal }) },
  } as unknown as Env;
  for (let minute = 1; minute <= 10; minute++) {
    await worker.scheduled({ cron: "* * * * *", scheduledTime: minute * 60_000 } as ScheduledController, bindings);
  }
  expect(fetch).toHaveBeenCalledTimes(10);
  expect(list).toHaveBeenCalledTimes(2);
  expect(renewDueGadgets).toHaveBeenCalledTimes(2);
  expect(scheduledRenewal).not.toHaveBeenCalled();
});
