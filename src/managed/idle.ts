import { APPROVAL_EVENTS_HEADER, APPROVAL_BATCH_SIZE, unwrapRecord, validApprovalId } from "../approval-policy";
import { MuseRpc } from "../noise";
import { receiveWeixin } from "./gateway";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "./muse-owner";
import { object, type ChannelConfig, type Incoming } from "./protocol";

export const RECEIVER_CRON = "* * * * *";
export const RECEIVER_PATH = "/internal/weixin/receiver";
export function receiverEnabled(env: Env) {
  return env.MANAGED_CHANNELS_ENABLED === "true"
    && (env as Env & { WEIXIN_WORKER_RECEIVER?: string }).WEIXIN_WORKER_RECEIVER === "true";
}

export function approvalSnapshot(event: unknown): string | null | undefined {
  const record = object(event);
  if (record.event !== "approvals.snapshot") return;
  const pending = object(record.payload).pending_approvals;
  if (!Array.isArray(pending) || pending.length > APPROVAL_BATCH_SIZE) return null;
  const ids = pending.map(entry => unwrapRecord(entry).approval_id);
  if (!ids.every(validApprovalId)) return null;
  return JSON.stringify([...new Set(ids)].sort());
}

type Lease = { id: string; since: number; started: number; lastOk: number | null; vm?: string };
type Start = { config: ChannelConfig; cursor: string };
const TAG = "weixin-receiver";
const lease = (ws: WebSocket) => ws.deserializeAttachment() as Lease;

/** The hibernatable control socket is the ownership record. No token or cursor in attachments. */
export class ReceiverPool {
  constructor(private ctx: DurableObjectState, private config: () => ChannelConfig | null,
    private cursor: () => string, private resume: () => void) {}

  private sockets() {
    return this.ctx.getWebSockets(TAG).filter(ws => ws.readyState === WebSocket.OPEN);
  }

  active() { return this.sockets().find(ws => lease(ws).started); }

  readyVm() {
    const snapshots = new Set(this.sockets().map(ws => lease(ws).vm).filter(Boolean));
    return snapshots.size === 1 ? [...snapshots][0] : undefined;
  }

  lastOk() {
    return this.sockets().reduce((last, ws) => Math.max(last, lease(ws).lastOk ?? 0), 0);
  }

  attach() {
    if (!this.config()?.enabled || this.sockets().some(ws => !lease(ws).started)) return new Response(null, { status: 204 });
    const { 0: client, 1: server } = new WebSocketPair();
    const id = crypto.randomUUID();
    const lastOk = this.lastOk() || null;
    this.ctx.acceptWebSocket(server, [TAG, id]);
    server.serializeAttachment({ id, since: Date.now(), started: 0, lastOk } satisfies Lease);
    this.promote();
    return new Response(null, { status: 101, webSocket: client, headers: { "X-Receiver": id } });
  }

  private promote() {
    if (this.active()) return;
    const next = this.sockets().find(ws => !lease(ws).started);
    const config = this.config();
    if (next && config?.enabled) {
      next.serializeAttachment({ ...lease(next), started: Date.now() });
      next.send(JSON.stringify({ config, cursor: this.cursor() } satisfies Start));
    } else if (config?.enabled) this.resume();
  }

  // A successor only takes over after the previous cursor is committed.
  accept(id: string, previous: string, commit: () => void) {
    const ws = this.active();
    if (!ws || lease(ws).id !== id || previous !== this.cursor() || !this.config()?.enabled) return false;
    commit();
    const lastOk = Date.now();
    ws.serializeAttachment({ ...lease(ws), lastOk });
    const next = this.sockets().find(peer => !lease(peer).started);
    if (!next || (lease(ws).vm && !lease(next).vm && Date.now() - lease(next).since < 30_000)) return true;
    next.serializeAttachment({ ...lease(next), lastOk });
    this.retire(ws);
    return false;
  }

  snapshot(id: string, vm?: string) {
    const ws = this.sockets().find(peer => lease(peer).id === id);
    if (!ws) return false;
    ws.serializeAttachment({ ...lease(ws), vm });
    return true;
  }

  retire(ws: WebSocket) {
    const current = lease(ws);
    ws.serializeAttachment({ ...current, started: 0, vm: undefined });
    try { ws.close(1000, "receiver released"); } catch { /* already closed */ }
    if (current.started) this.promote();
  }

  reset() {
    for (const ws of this.sockets()) {
      ws.serializeAttachment({ ...lease(ws), started: 0, vm: undefined });
      ws.close(1000, "configuration changed");
    }
  }

  check() {
    for (const ws of this.sockets()) {
      const state = lease(ws);
      // One iLink call can wait 45 seconds. A missing Worker close event must not stop reception.
      if (Date.now() - Math.max(state.started || state.since, state.lastOk ?? 0) > 55_000) this.retire(ws);
    }
  }
}

/** Keep the approval listener on the scheduled Worker while the DO has no active turn. */
async function follow(env: Env, id: string, signal: AbortSignal) {
  const channels = env.MOBILE.getByName("channels");
  const credentials = env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID);
  const response = await credentials.fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, {
    headers: { Upgrade: "websocket", [MUSE_ACCOUNT_HEADER]: PRIMARY_ACCOUNT_ID, [APPROVAL_EVENTS_HEADER]: "1" },
  }));
  const socket = response.webSocket;
  if (!socket) { await response.body?.cancel(); return; }
  const vm = response.headers.get(MUSE_VM_HEADER);
  if (signal.aborted || !vm || vm.length > 256 || response.headers.get(MUSE_ACCOUNT_HEADER) !== PRIMARY_ACCOUNT_ID
      || response.headers.get(APPROVAL_EVENTS_HEADER) !== "1") {
    socket.accept(); socket.close(1000, "no subscription"); return;
  }
  const rpc = await MuseRpc.connect(socket);
  if (signal.aborted) { rpc.close(); return; }
  const close = () => rpc.close();
  signal.addEventListener("abort", close);
  let last: string | null | undefined;
  let events = Promise.resolve();
  try {
    await rpc.subscribe("/chat/subscribe", {}, event => {
      const snapshot = approvalSnapshot(event);
      if (snapshot === undefined || snapshot === last) return;
      last = snapshot;
      events = events.then(async () => {
        if (!await channels.receiverSnapshot(id, snapshot === null ? undefined : vm)) return close();
        if (snapshot && snapshot !== "[]") await credentials.checkApprovalEvent(PRIMARY_ACCOUNT_ID);
      }).catch(close);
    }, 0);
  } finally {
    signal.removeEventListener("abort", close);
    close();
    await events;
    if (!signal.aborted) await channels.receiverSnapshot(id, undefined);
  }
}

export async function scheduledReceiver(env: Env) {
  if (!receiverEnabled(env)) return;
  const channels = env.MOBILE.getByName("channels");
  const response = await channels.fetch(new Request("https://internal" + RECEIVER_PATH, { headers: { Upgrade: "websocket" } }));
  const control = response.webSocket;
  if (!control) { await response.body?.cancel(); return; }
  const id = response.headers.get("X-Receiver")!;
  const stop = new AbortController();
  let begin!: (value: Start | null) => void;
  const start = new Promise<Start | null>(resolve => { begin = resolve; });
  let disconnected!: () => void;
  const closed = new Promise<void>(resolve => { disconnected = resolve; });
  const finish = () => { stop.abort(); begin(null); };
  const disconnect = () => { finish(); disconnected(); };
  control.addEventListener("close", disconnect);
  control.addEventListener("error", disconnect);
  control.addEventListener("message", event => {
    try { begin(JSON.parse(String(event.data))); } catch { finish(); }
  });
  control.accept();
  const timer = setTimeout(finish, 220_000);
  let subscription: Promise<void> | undefined;
  try {
    if (env.AUTO_APPROVAL_ENABLED === "true" && env.AUTO_APPROVAL_EVENTS_ENABLED === "true") {
      subscription = follow(env, id, stop.signal).catch(() => {});
    }
    const input = await start;
    if (!input || stop.signal.aborted) return;
    await receiveWeixin(input.config, input.cursor, stop.signal, (messages: Incoming[], previous, next) =>
      channels.commitReceiverBatch(id, messages, previous, next));
  } catch {
    // The durable receiver resumes from the last committed batch on disconnect.
    console.warn(JSON.stringify({ event: "weixin_receiver_interrupted" }));
  } finally {
    clearTimeout(timer);
    finish();
    try { control.close(1000, "poll finished"); } catch { disconnected(); }
    // Let the close handshake and pending approval notification finish before
    // the scheduled event releases its subrequests. Never delay the next poll.
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const deadline = new Promise<void>(resolve => { timeout = setTimeout(resolve, 5_000); });
    try { await Promise.race([Promise.all([closed, subscription]), deadline]); }
    finally { clearTimeout(timeout); }
  }
}
