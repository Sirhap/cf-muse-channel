import { explicitReplyParent, NativeTurns, RECENT_TURN_MS, RUNNER_FRESH_MS } from "./turns";
import { bytesToBase64, downloadAndDecryptInbound, extractOutboundFiles, imageMimeForExtension, inboundMediaKey, MAX_INLINE_IMAGE_BYTES, presentationMedia, writeSandboxFile } from "./media";
import { MuseOwnerUnavailable, type OwnedRpc, type MuseOwner } from "./muse-owner";
import { failureCode, object, string, type Incoming } from "./protocol";
import type { MuseRpc } from "../noise";
import { channelReply } from "./reply";
import { ManagedStore, type Task } from "./store";

type StreamItem =
  | { type: "text"; text: string }
  | { type: "image"; mime_type: string; filename: string; data_base64: string };

const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 3;
const PENDING_ASSISTANT_CHECKS = 3;
const SETTLED_HISTORY_BATCH = 8;
const SETTLED_HISTORY_MS = 5 * 60_000;
const IDLE_HISTORY_MS = 60_000;
const STALE_HISTORY_MS = 60 * 60_000;
const RECENT_INPUT_MS = 20 * 60_000;
const MAX_HISTORY_RETRY_MS = 5 * 60_000;
const GADGET_ACK_TIMEOUT_MS = 15_000;
const GADGET_PENDING_TTL_MS = 5 * 60_000;
const GADGET_PENDING_LIMIT = 32;
const GADGET_REPLY_MAX_BYTES = 64 * 1024;
const GADGET_HISTORY_RETRY_MS = 5 * 60_000;
const MISSING_HISTORY_RETRY_MS = 30 * 60_000;
export function isMissingMuseSession(error: unknown): boolean {
  return error instanceof Error && (error.message === "rpc_http_404" || error.message === "rpc_http_410");
}
const STOP_UNCONFIRMED = "无法确认 Muse 是否收到停止请求；未自动重试。请先检查任务状态。";
const FINAL_ASSISTANT_STATES = new Set(["completed", "complete", "succeeded", "failed", "error", "cancelled", "canceled"]);
type HistoryEvent = Record<string, unknown> & { seq: number };
interface PendingAssistant extends Record<string, SqlStorageValue> { message: string; seq: number; }
interface ReceiptInput { task: Task; after: number; }

export interface NativeSession extends Record<string, SqlStorageValue> {
  session: string;
  conversation: string;
  generation: number;
  route: string;
  cursor: number;
  awaiting: number;
  last_checked: number;
  muse_account: string | null;
  muse_vm: string | null;
  history_more: number;
  history_retry_at: number;
  history_failures: number;
  gadget_history_denied: number;
}
type Commit = <T>(operation: () => T) => T;

/** Native Muse owns turn scheduling. This relay persists transport receipts only. */
export class NativeConversations {
  readonly turns: NativeTurns;
  private quietAfter?: { checked: number; session: string };
  private resolving = new Map<string, Promise<MuseOwner>>();
  private runnerChecks = new Map<string, { at: number; running: boolean }>();

  constructor(private store: ManagedStore, private rpc: OwnedRpc, private commit: Commit,
    private watch: (session: string, owner: MuseOwner, gadgetClient?: MuseRpc) => void, private accountIds: () => Promise<string[]>,
    private trackGadgetReceipt: (operation: Promise<boolean>) => void = (operation) => { void operation.catch(() => {}); }) {
    store.sql.exec(`CREATE TABLE IF NOT EXISTS native_sessions(
      session TEXT PRIMARY KEY, conversation TEXT NOT NULL, generation INTEGER NOT NULL,
      route TEXT NOT NULL, cursor INTEGER NOT NULL, awaiting INTEGER NOT NULL DEFAULT 1,
      last_checked INTEGER NOT NULL DEFAULT 0, muse_account TEXT, muse_vm TEXT,
      history_more INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation,generation))`);
    const columns = store.sql.exec<{ name: string }>("PRAGMA table_info(native_sessions)").toArray();
    if (!columns.some(({ name }) => name === "muse_account")) store.sql.exec("ALTER TABLE native_sessions ADD COLUMN muse_account TEXT");
    if (!columns.some(({ name }) => name === "muse_vm")) store.sql.exec("ALTER TABLE native_sessions ADD COLUMN muse_vm TEXT");
    if (!columns.some(({ name }) => name === "history_more")) {
      store.sql.exec("ALTER TABLE native_sessions ADD COLUMN history_more INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some(({ name }) => name === "history_retry_at")) {
      store.sql.exec("ALTER TABLE native_sessions ADD COLUMN history_retry_at INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some(({ name }) => name === "history_failures")) {
      store.sql.exec("ALTER TABLE native_sessions ADD COLUMN history_failures INTEGER NOT NULL DEFAULT 0");
    }
    if (!columns.some(({ name }) => name === "gadget_history_denied")) {
      store.sql.exec("ALTER TABLE native_sessions ADD COLUMN gadget_history_denied INTEGER NOT NULL DEFAULT 0");
    }
    store.sql.exec(`CREATE TABLE IF NOT EXISTS native_pending_assistant (
      session TEXT NOT NULL, message TEXT NOT NULL, seq INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(session,message))`);
    store.sql.exec(`CREATE TABLE IF NOT EXISTS native_gadget_early_final (
      session TEXT NOT NULL, message TEXT NOT NULL, parent TEXT NOT NULL, event TEXT NOT NULL,
      observed_at INTEGER NOT NULL, PRIMARY KEY(session,message))`);
    store.sql.exec(`CREATE INDEX IF NOT EXISTS native_gadget_early_parent ON native_gadget_early_final(session,parent)`);
    store.sql.exec(`CREATE INDEX IF NOT EXISTS native_gadget_early_expiry ON native_gadget_early_final(observed_at)`);
    store.sql.exec("CREATE INDEX IF NOT EXISTS native_retry_due ON native_sessions(history_retry_at) WHERE history_retry_at>0");
    store.sql.exec("CREATE INDEX IF NOT EXISTS native_more ON native_sessions(session) WHERE history_more=1");
    // Keep old generations available for explicit recovery, out of recurring idle scans.
    // A late /session/start can also finish after /new, so fence both insertion and retirement.
    if (!columns.some(({ name }) => name === "retired")) commit(() => {
      store.sql.exec("ALTER TABLE native_sessions ADD COLUMN retired INTEGER NOT NULL DEFAULT 0");
      store.sql.exec(`UPDATE native_sessions SET retired=1 WHERE NOT EXISTS (
        SELECT 1 FROM conversations c WHERE c.id=native_sessions.conversation AND c.generation=native_sessions.generation)`);
    });
    store.sql.exec(`CREATE TRIGGER IF NOT EXISTS native_session_late_insert AFTER INSERT ON native_sessions
      WHEN NOT EXISTS(SELECT 1 FROM conversations WHERE id=NEW.conversation AND generation=NEW.generation)
      BEGIN UPDATE native_sessions SET retired=1 WHERE session=NEW.session; END`);
    store.sql.exec(`CREATE TRIGGER IF NOT EXISTS native_session_retire AFTER UPDATE OF generation ON conversations
      WHEN OLD.generation<>NEW.generation BEGIN
        UPDATE native_sessions SET retired=1 WHERE conversation=OLD.id AND generation=OLD.generation;
      END`);
    store.sql.exec(`CREATE INDEX IF NOT EXISTS native_scan_due ON native_sessions(awaiting,last_checked,session)
      WHERE retired=0 AND history_retry_at=0`);
    this.turns = new NativeTurns(store, commit);
    store.sql.exec("CREATE INDEX IF NOT EXISTS native_working ON native_runner_snapshot(observed_at,session) WHERE runner='working'");
  }

  private events(response: unknown) {
    const data = object(response);
    if (!Array.isArray(data.chat_events)) throw new Error("history_unavailable");
    return data.chat_events.map(object).filter((event) => Number.isSafeInteger(event.seq))
      .sort((a, b) => Number(a.seq) - Number(b.seq));
  }

  private historyPath(session: string, limit: number) {
    return "/chat/history?session_id=" + encodeURIComponent(session) + "&limit=" + limit;
  }

  private async historyPage(session: string, owner: MuseOwner, after: number, limit = HISTORY_PAGE_SIZE) {
    let response: unknown;
    for (;;) {
      try {
        response = await this.rpc(async (client, _owner, transport) => {
          try { return await client.call(this.historyPath(session, limit) + "&after_seq=" + after, 0); }
          catch (error) {
            if (transport === "gadget" && error instanceof Error && error.message === "rpc_http_403") {
              throw new Error("gadget_history_denied");
            }
            throw error;
          }
        }, owner);
        break;
      } catch (error) {
        if (limit === 1 || !(error instanceof Error) || error.message !== "rpc_body_limit") throw error;
        limit = Math.floor(limit / 2);
      }
    }
    const data = object(response);
    if (typeof data.has_more !== "boolean" || !Array.isArray(data.chat_events) || data.chat_events.length > limit) {
      throw new Error("history_page_invalid");
    }
    const rows = data.chat_events.map(object);
    const events: HistoryEvent[] = [];
    for (const row of rows) {
      const { seq } = row;
      const eventSession = object(row.payload).session_id;
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0 || !string(row.event_name)
          || (eventSession !== undefined && eventSession !== session)) throw new Error("history_page_invalid");
      if (seq > after) events.push({ ...row, seq });
    }
    events.sort((a, b) => a.seq - b.seq);
    if (!events.length && (data.has_more || rows.length)) throw new Error("history_page_no_progress");
    return { events, more: data.has_more, limit };
  }

  sessions() {
    return this.store.sql.exec<NativeSession>(`SELECT n.* FROM native_sessions n JOIN conversations c ON c.id=n.conversation
      WHERE c.generation=n.generation OR n.history_more=1 OR n.history_retry_at>0
        OR EXISTS(SELECT 1 FROM native_turns t WHERE t.session=n.session AND t.phase IN ('attempting','submitted','received') AND t.input_at>=?)
        OR EXISTS(SELECT 1 FROM native_runner_snapshot r WHERE r.session=n.session AND r.runner='working')
        OR EXISTS(SELECT 1 FROM native_pending_assistant p WHERE p.session=n.session)
        OR EXISTS(SELECT 1 FROM tasks t WHERE t.session=n.session AND t.state='unknown') ORDER BY n.last_checked`,
      Date.now()-RECENT_TURN_MS).toArray();
  }

  /** Fetch only due sessions. Pending receipts and incomplete replies bypass the quiet-session cadence. */
  dueSessions(now: number): NativeSession[] {
    const urgent = this.store.sql.exec<NativeSession>(`WITH due(session) AS (
      SELECT session FROM native_sessions WHERE history_more=1
      UNION SELECT session FROM native_sessions WHERE history_retry_at>0 AND history_retry_at<=?
      UNION SELECT session FROM native_pending_assistant
      UNION SELECT session FROM native_turns WHERE input_at>=? AND phase IN ('attempting','submitted','received')
      UNION SELECT r.session FROM native_runner_snapshot r JOIN native_sessions n USING(session)
        WHERE r.runner='working' AND (r.observed_at>=? OR n.last_checked<=?)
    ) SELECT n.* FROM due JOIN native_sessions n USING(session)
      WHERE n.history_retry_at<=? ORDER BY n.last_checked`,
      now, now-RECENT_TURN_MS, now-RUNNER_FRESH_MS, now-IDLE_HISTORY_MS, now).toArray();
    const active = new Set(urgent.map(row => row.session));
    const waiting = this.store.sql.exec<NativeSession>(`SELECT * FROM native_sessions
      WHERE retired=0 AND history_retry_at=0 AND awaiting=1 AND last_checked<=?
      ORDER BY last_checked`, now-IDLE_HISTORY_MS).toArray();
    for (const row of waiting) if (!active.has(row.session)) urgent.push(row);

    // Seek from the previous batch instead of sorting every overdue row on each wake.
    // Failed reads leave last_checked unchanged, so wrap once to avoid starving newer sessions.
    const cutoff = now - SETTLED_HISTORY_MS;
    const previous = this.quietAfter;
    const page = (wrap: boolean, limit: number) => {
      const range = previous ? `AND (last_checked,session) ${wrap ? "<=" : ">"} (?,?)` : "";
      const bounds = previous ? [previous.checked, previous.session] : [];
      return this.store.sql.exec<NativeSession>(`SELECT * FROM native_sessions
        WHERE retired=0 AND history_retry_at=0 AND awaiting=0 AND last_checked<=? ${range}
        ORDER BY last_checked,session LIMIT ?`, cutoff, ...bounds, limit).toArray();
    };
    const quiet = page(false, SETTLED_HISTORY_BATCH);
    if (previous && quiet.length < SETTLED_HISTORY_BATCH) {
      quiet.push(...page(true, SETTLED_HISTORY_BATCH - quiet.length));
    }
    const last = quiet.at(-1);
    this.quietAfter = last && { checked: last.last_checked, session: last.session };
    return urgent.concat(quiet.filter(row => !active.has(row.session)));
  }

  /** Absolute idle deadline. Project a successful scan only for the pre-I/O recovery alarm. */
  nextIdleCheck(now: number, projected = false): number | null {
    // Two ordered index seeks avoid re-reading every session for a single MIN(expression).
    const first = (awaiting: number, delay: number) => {
      const row = this.store.sql.exec<{ last_checked: number }>(`SELECT last_checked FROM native_sessions
        WHERE retired=0 AND history_retry_at=0 AND awaiting=? ORDER BY last_checked LIMIT 1`, awaiting).toArray()[0];
      return row ? Math.max(row.last_checked, projected ? now : 0) + delay : Infinity;
    };
    const at = Math.min(first(1, IDLE_HISTORY_MS), first(0, SETTLED_HISTORY_MS));
    return Number.isFinite(at) ? Math.max(now, at) : null;
  }

  needsHistoryCheck() {
    return this.turns.anyNewWork() || Boolean(this.store.sql.exec(`SELECT 1 FROM native_sessions
      WHERE history_retry_at>0 AND history_retry_at<=?
      UNION ALL SELECT 1 FROM native_sessions WHERE history_more=1 AND history_retry_at<=?
      UNION ALL SELECT 1 FROM native_pending_assistant p JOIN native_sessions n ON n.session=p.session
        WHERE n.gadget_history_denied=0 OR n.history_retry_at<=? LIMIT 1`, Date.now(), Date.now(), Date.now()).toArray().length);
  }

  nextHistoryRetry(): number | null {
    return this.store.sql.exec<{ at: number | null }>("SELECT MIN(history_retry_at) at FROM native_sessions WHERE history_retry_at>0").one().at;
  }

  /** Do not let unreachable historical sessions run the interactive retry loop forever. */
  deferStaleHistory(binding: NativeSession, now = Date.now()): boolean {
    const current = this.session(binding.session);
    if (!current || current.route !== binding.route || !current.last_checked
        || current.last_checked > now - STALE_HISTORY_MS || current.history_more) return false;
    const activeInput = this.store.sql.exec(`SELECT 1 FROM tasks
      WHERE conversation=? AND generation=?
        AND (state IN ('queued','submitting','running','unknown') OR (state='submitted' AND created_at>?)) LIMIT 1`,
      current.conversation, current.generation, now - RECENT_INPUT_MS).toArray().length;
    const pendingReply = this.store.sql.exec("SELECT 1 FROM native_pending_assistant WHERE session=? LIMIT 1", current.session).toArray().length;
    if (activeInput || pendingReply) return false;
    const delay = Math.min(MAX_HISTORY_RETRY_MS, 30_000 * (2 ** Math.min(current.history_failures, 4)));
    this.store.sql.exec("UPDATE native_sessions SET history_retry_at=?,history_failures=history_failures+1 WHERE session=?",
      now + delay, current.session);
    return true;
  }

  session(id: string): NativeSession | null {
    return this.store.sql.exec<NativeSession>("SELECT * FROM native_sessions WHERE session=?", id).toArray()[0] ?? null;
  }

  /** A positive history response plus definitive misses on the other enabled accounts establishes ownership. */
  async resolveOwner(session: string): Promise<MuseOwner> {
    const binding = this.session(session);
    if (binding?.muse_account && binding.muse_vm) return { account: binding.muse_account, vm: binding.muse_vm };
    const pending = this.resolving.get(session);
    if (pending) return pending;
    const check = this.discoverOwner(session).finally(() => this.resolving.delete(session));
    this.resolving.set(session, check);
    return check;
  }

  private async discoverOwner(session: string): Promise<MuseOwner> {
    const proposals = await Promise.all((await this.accountIds()).map(async (account) => {
      try {
        return await this.rpc(async (client, owner) => {
          this.events(await client.call(this.historyPath(session, 1), 0));
          return owner;
        }, { account });
      } catch (error) {
        if (error instanceof Error && ["rpc_http_404", "muse_account_unconfigured"].includes(error.message)) return null;
        throw new MuseOwnerUnavailable("muse_owner_unresolved");
      }
    }));
    const matches = proposals.filter((owner): owner is MuseOwner => owner !== null);
    if (matches.length !== 1) throw new MuseOwnerUnavailable("muse_owner_unresolved");
    const [owner] = matches;
    this.store.sql.exec("UPDATE native_sessions SET muse_account=?,muse_vm=? WHERE session=? AND muse_account IS NULL",
      owner.account, owner.vm, session);
    return owner;
  }

  /** Task IDs preserve arrival order even within a single poll and across channels.
   * A group may have multiple senders. Only currently authorized evidence qualifies. */
  latestInbound(channel: Incoming["channel"], account: string, chat?: string, group?: boolean, allowed?: string[]) {
    const filters = ["r.channel=?", "r.account=?"];
    const values: SqlStorageValue[] = [channel, account];
    if (chat !== undefined) { filters.push("r.chat=?"); values.push(chat); }
    if (group !== undefined) { filters.push("r.is_group=?"); values.push(Number(group)); }
    if (allowed) {
      filters.push("CASE WHEN r.is_group=1 THEN r.sender ELSE r.chat END IN (SELECT value FROM json_each(?))");
      values.push(JSON.stringify(allowed));
    }
    const row = this.store.sql.exec<{ route: string; id: number }>(
      `SELECT t.route,t.id FROM inbound_routes r JOIN tasks t ON t.id=r.task_id
       WHERE ${filters.join(" AND ")} ORDER BY r.task_id DESC LIMIT 1`, ...values).toArray()[0];
    return row ? { route: JSON.parse(row.route) as Incoming, id: row.id } : null;
  }

  latestRoute(channel: Incoming["channel"], account: string, chat?: string, group?: boolean, allowed?: string[]): Incoming | null {
    return this.latestInbound(channel, account, chat, group, allowed)?.route ?? null;
  }

  private async bind(task: Task): Promise<NativeSession> {
    const existing = this.store.sql.exec<NativeSession>("SELECT * FROM native_sessions WHERE conversation=? AND generation=?", task.conversation, task.generation).toArray()[0];
    if (existing) return existing;
    const conversation = this.store.sql.exec<{ generation: number; session: string | null }>("SELECT generation,session FROM conversations WHERE id=?", task.conversation).one();
    const key = "session:" + task.conversation + ":" + task.generation;
    const session = task.session ?? this.store.get<string>(key) ?? (conversation.generation === task.generation ? conversation.session : null);
    if (!session) {
      return this.rpc(async (client, owner) => {
        const started = object(await client.call("/session/start", 0, "POST", {
          method: "/api/session/start", params: { origin: "fresh", lifecycle: "persistent", title: "CF managed channel" },
        }));
        const created = string(started.session_id);
        if (!created) throw new Error("session_unavailable");
        this.commit(() => {
          this.insertSession(task, created, owner, 0);
          this.store.set(key, created);
          this.store.sql.exec("UPDATE conversations SET session=? WHERE id=? AND generation=?", created, task.conversation, task.generation);
        });
        return this.session(created)!;
      }, undefined, this.store.excludedAccount(task), (JSON.parse(task.route) as Incoming).channel);
    }
    // Existing delivered replies form the initial boundary. Unsettled old turns
    // instead start at their original boundary so an upgrade cannot lose a reply.
    const unfinished = this.store.sql.exec<{ baseline: number }>(
      "SELECT baseline FROM tasks WHERE conversation=? AND generation=? AND session=? AND state IN ('running','unknown','submitting')", task.conversation, task.generation, session).toArray();
    const owner = await this.resolveOwner(session);
    const cursor = unfinished.length ? Math.min(...unfinished.map((row) => row.baseline)) : Math.max(0, ...this.events(
      await this.rpc((client) => client.call(this.historyPath(session, 20), 0), owner)).map((event) => Number(event.seq)));
    this.insertSession(task, session, owner, cursor);
    return this.session(session)!;
  }

  private insertSession(task: Task, session: string, owner: MuseOwner, cursor: number) {
    this.store.sql.exec("INSERT INTO native_sessions(session,conversation,generation,route,cursor,muse_account,muse_vm) VALUES (?,?,?,?,?,?,?)",
      session, task.conversation, task.generation, task.route, cursor, owner.account, owner.vm);
  }

  /** A successfully sent input never waits for an earlier assistant reply. */
  async forward(task: Task): Promise<string | null> {
    if (task.text.trim() === "/stop") {
      const row = this.store.sql.exec<{ session: string | null }>("SELECT session FROM conversations WHERE id=? AND generation=?", task.conversation, task.generation).toArray()[0];
      if (row?.session) {
        const owner = await this.resolveOwner(row.session);
        let attempted = false;
        const finishUnconfirmed = () => {
          // Cancel has no chat device receipt and is unsafe to replay. Finish
          // the local control task without claiming the cancellation happened.
          if (this.store.task(task.id).state === "submitting") {
            this.commit(() => this.store.complete(task, STOP_UNCONFIRMED, "failed"));
          }
          return row.session;
        };
        try {
          const sent = await this.rpc(async (client) => {
            const claimed = this.store.sql.exec("UPDATE tasks SET state='submitting',session=? WHERE id=? AND state='queued' RETURNING id", row.session, task.id).toArray();
            if (!claimed.length) return false;
            attempted = true;
            await client.call("/chat/cancel", 0, "POST", { session_id: row.session });
            return true;
          }, owner);
          if (!sent) return attempted ? finishUnconfirmed() : row.session;
        } catch (error) {
          if (!attempted) throw error;
          return finishUnconfirmed();
        }
      }
      this.commit(() => this.store.complete(task, row?.session ? "已向 Muse 发送停止请求。" : "当前没有已连接的 Muse 会话。"));
      return row?.session ?? null;
    }
    const binding = await this.bind(task);
    const owner = await this.resolveOwner(binding.session);
    const route = JSON.parse(task.route) as Incoming;
    const device = "cf-managed-" + crypto.randomUUID();
    const streamItems = await this.stageInboundMedia(task, route, owner, binding.session, device);
    try {
      const sent = await this.rpc(async (client, _owner, transport) => {
        const claimed = this.commit(() => {
          const changed = this.store.sql.exec("UPDATE tasks SET state='submitting',session=?,baseline=? WHERE id=? AND state='queued' RETURNING id",
            binding.session, binding.cursor, task.id).toArray().length === 1;
          if (!changed) return false;
          this.turns.claim(task, binding.session, device);
          this.store.set("device:" + task.id, device);
          this.store.set("native-input:" + task.id, { sending_at: Date.now() });
          this.store.sql.exec("UPDATE native_sessions SET route=?,awaiting=1,history_retry_at=CASE WHEN gadget_history_denied=1 THEN history_retry_at ELSE 0 END,history_failures=0 WHERE session=?", task.route, binding.session);
          return true;
        });
        if (!claimed) return false;
        this.watch(binding.session, owner, transport === "gadget" ? client : undefined);
        const body = { session_id: binding.session, node_id: device, capabilities: {}, items: streamItems };
        if (transport === "gadget") {
          // Register the buffered ACK reader before sending, but wait for only
          // the send boundary here. Later channel inputs need not await this ACK.
          const stream = client.openCall("/chat/stream", 0, "POST", { ...body, output_modality: "text" }, GADGET_ACK_TIMEOUT_MS);
          await stream.sent;
          this.trackGadgetReceipt(stream.response.then((result) => this.captureGadgetAck(task.id, binding.session, owner, device, result))
            .catch(() => { this.markGadgetUnconfirmed(task.id); return false; }));
        } else await client.open("/chat/stream", 0, "POST", body);
        return true;
      }, owner);
      if (!sent) return null;
      this.commit(() => {
        this.store.sql.exec("UPDATE tasks SET state='submitted' WHERE id=? AND state='submitting'", task.id);
        this.turns.sent(task.id);
        this.store.clearFailover(task);
        this.store.set("native-input:" + task.id, { ...this.store.get<object>("native-input:" + task.id), submitted_at: Date.now() });
      });
    } catch (error) {
      const state = this.store.task(task.id).state;
      if (state === "submitted" && this.turns.hasReceipt(task.id)) return binding.session;
      if (state !== "submitting") throw error;
      // Recovery only inspects this device receipt; it never resends this input.
      this.commit(() => {
        this.store.sql.exec("UPDATE tasks SET state='unknown' WHERE id=?", task.id);
        this.turns.uncertain(task.id);
      });
    }
    return binding.session;
  }

  /** Always stage the files. Inline only the images that fit in one encoded chat request. */
  private async stageInboundMedia(task: Task, route: Incoming, owner: MuseOwner, session: string, device: string): Promise<StreamItem[]> {
    if (!route.media?.length) return [{ type: "text", text: task.text }];
    const notes: string[] = [];
    const images: { mime: string; filename: string; bytes: Uint8Array }[] = [];
    let bytesLeft = MAX_INLINE_IMAGE_BYTES;
    const mediaKey = await inboundMediaKey(route, task.message_id);
    for (let index = 0; index < route.media.length; index++) {
      const item = route.media[index];
      const label = item.kind === "image" ? "图片" : item.kind === "video" ? "视频" : "文件";
      try {
        const { bytes, ext } = await downloadAndDecryptInbound(item);
        const filename = `${mediaKey}_${index}.${ext}`;
        const relPath = `workspace/cf-inbound-media/${filename}`;
        await writeSandboxFile((op) => this.rpc(op, owner), relPath, bytes);
        const mime = item.kind === "image" ? imageMimeForExtension(ext) : null;
        if (mime && bytes.length <= bytesLeft) {
          images.push({ mime, filename, bytes });
          bytesLeft -= bytes.length;
        }
        notes.push(`[已附${label}，已保存到沙箱路径：/home/hatch/${relPath}（${bytes.length} 字节）]`);
      } catch (error) {
        if (error instanceof MuseOwnerUnavailable) throw error;
        const code = error instanceof Error ? error.message : "unknown_error";
        const reason = code === "media_too_large"
          ? "超过 CF 托管 6MB 单文件上限"
          : `下载或解密失败（${code}）`;
        notes.push(`[用户发送的${label}未能转存到沙箱：${reason}]`);
      }
    }
    const baseText = task.text === "[图片]" && images.length > 0
      ? "请识别并查看用户发送的图片。"
      : task.text;
    const promptText = notes.length ? `${baseText}\n\n${notes.join("\n")}` : baseText;
    const items: StreamItem[] = [{ type: "text", text: promptText }];
    if (!images.length) return items;
    // Count escaped UTF-8 text and the larger Gadget envelope before allocating any base64 strings.
    const encodedSize = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    let remaining = 2 * 1024 * 1024 - encodedSize({
      session_id: session, node_id: device, capabilities: {}, items, output_modality: "text",
    });
    for (const { mime, filename, bytes } of images) {
      const image = { type: "image" as const, mime_type: mime, filename, data_base64: "" };
      const size = 1 + encodedSize(image) + 4 * Math.ceil(bytes.length / 3);
      if (size > remaining) continue;
      remaining -= size;
      image.data_base64 = bytesToBase64(bytes);
      items.push(image);
    }
    return items;
  }

  /** Adopt any old in-flight transport receipt without resubmitting the message. */
  async recoverLegacy() {
    // A previous process can die between claiming /stop and getting its RPC
    // response. The runtime marks the interrupted attempt unknown on restart.
    const interruptedStops = this.store.sql.exec<Task>(
      "SELECT * FROM tasks WHERE state='unknown' AND instr(text,'/stop')>0").toArray()
      .filter((task) => task.text.trim() === "/stop");
    if (interruptedStops.length) this.commit(() => {
      for (const task of interruptedStops) this.store.complete(task, STOP_UNCONFIRMED, "failed");
    });
    const rows = this.store.sql.exec<Task>(`SELECT t.* FROM tasks t LEFT JOIN native_sessions n ON n.session=t.session
      WHERE t.session IS NOT NULL AND (t.state='running' OR (t.state='unknown' AND n.session IS NULL)) ORDER BY t.id`).toArray();
    for (const task of rows) {
      try {
        await this.bind(task);
        if (task.state === "running") {
          await this.resolveOwner(task.session!);
          this.store.sql.exec("UPDATE tasks SET state='submitted' WHERE id=?", task.id);
        }
      } catch (error) {
        this.store.set("task-error:" + task.id, { code: failureCode(error), at: Date.now() });
      }
    }
  }

  /** Commit each page before requesting the next one. Unfinished replies have their own durable retry position. */
  async collect(requested: NativeSession): Promise<boolean> {
    const binding = this.session(requested.session) ?? requested;
    const owner = await this.resolveOwner(binding.session);
    if (this.turns.newWork(binding.session)) this.watch(binding.session, owner);
    if (binding.gadget_history_denied && binding.history_retry_at > Date.now()) return false;
    try { return await this.collectHistory(binding, owner); }
    catch (error) {
      const acl = error instanceof Error && error.message === "gadget_history_denied";
      if (acl || binding.gadget_history_denied) {
        // Permission denial isn't missing history or a complete drain. Keep
        // evidence intact and back off even if a later probe only times out.
        this.store.sql.exec(`UPDATE native_sessions SET gadget_history_denied=1,history_retry_at=?
          WHERE session=? AND muse_account=? AND muse_vm=?`, Date.now() + GADGET_HISTORY_RETRY_MS, binding.session, owner.account, owner.vm);
      }
      if (!acl) throw error;
      return false;
    }
  }

  private async collectHistory(binding: NativeSession, owner: MuseOwner) {
    const epoch = this.turns.stamp(binding.session);
    const terminalAtStart = this.turns.terminalObserved(binding.session);
    let drained = false;
    const pending = this.store.sql.exec<PendingAssistant>(
      "SELECT message,seq FROM native_pending_assistant WHERE session=? ORDER BY checked_at,seq LIMIT ?",
      binding.session, PENDING_ASSISTANT_CHECKS).toArray();

    let after = binding.cursor;
    let pageSize = HISTORY_PAGE_SIZE;
    let produced = false;
    for (let index = 0; index < MAX_HISTORY_PAGES; index++) {
      const { events, more, limit } = await this.historyPage(binding.session, owner, after, pageSize);
      pageSize = limit;
      const through = events.at(-1)?.seq ?? after;
      const outputs = new Map<string, HistoryEvent>();
      for (const event of events) {
        if (event.event_name === "message.assistant") {
          const identity = this.assistantIdentity(event);
          if (!identity) throw new Error("assistant_identity_unavailable");
          outputs.set(identity, event);
        } else if (event.event_name === "delta.presentation") {
          const presentation = object(event.payload);
          const identity = string(presentation.id) || this.assistantIdentity(event) || String(event.seq);
          outputs.set("presentation:" + identity, event);
        }
      }

      this.commit(() => {
        if (through > after) this.confirmInputs(events,
          this.receiptInputs(binding.session, events.some((event) => event.event_name === "message.user")), after, through);
        for (const [identity, event] of outputs) {
          if (event.event_name === "delta.presentation") {
            const payload = object(event.payload);
            const files = presentationMedia(payload);
            if (files.length && this.queueOutput(binding, owner, identity, event, "", files)) produced = true;
          } else if (this.acceptAssistant(binding, owner, identity, event)) produced = true;
        }
        // Empty event hints often arrive in bursts. Only checkpoint an unchanged timestamp once per minute.
        if (through !== after || more || index > 0 || binding.history_more || binding.history_retry_at
            || Date.now() - binding.last_checked >= IDLE_HISTORY_MS) {
          this.store.sql.exec("UPDATE native_sessions SET cursor=?,history_more=?,last_checked=? WHERE session=?",
            through, Number(more), Date.now(), binding.session);
        }
      });
      after = through;
      if (!more) { drained = true; break; }
    }
    if (await this.recheckAssistant(binding, owner, pending)) produced = true;
    await this.reconcileEarlierInputs(binding, owner, after);
    if (drained && terminalAtStart && !this.store.sql.exec("SELECT 1 FROM native_pending_assistant WHERE session=? LIMIT 1", binding.session).toArray().length) {
      this.commit(() => this.turns.settleDrained(binding.session, epoch));
    }
    if (binding.history_retry_at || binding.history_failures || binding.gadget_history_denied) {
      this.store.sql.exec("UPDATE native_sessions SET history_retry_at=0,history_failures=0,gadget_history_denied=0 WHERE session=? AND route=?",
        binding.session, binding.route);
    }
    return produced;
  }

  private markGadgetUnconfirmed(taskId: number) {
    this.commit(() => {
      if (this.turns.hasReceipt(taskId)) return;
      this.store.sql.exec("UPDATE tasks SET state='unknown' WHERE id=? AND state IN ('submitting','submitted')", taskId);
      this.turns.uncertain(taskId);
    });
  }

  private captureGadgetAck(taskId: number, session: string, owner: MuseOwner, device: string, raw: unknown) {
    const response = object(raw);
    const data = object(response.result ?? response);
    const id = string(data.message_id) || string(data.reply_to_message_id);
    if (response.ok === false || response.error || data.session_id !== session || data.is_thread === false || !id || id.length > 512) {
      this.markGadgetUnconfirmed(taskId);
      return false;
    }
    const binding = this.session(session);
    if (!binding || binding.muse_account !== owner.account || binding.muse_vm !== owner.vm) {
      this.markGadgetUnconfirmed(taskId);
      return false;
    }
    return this.commit(() => {
      const task = this.store.task(taskId);
      const turn = this.store.sql.exec<{ device_id: string; muse_message: string | null }>(
        "SELECT device_id,muse_message FROM native_turns WHERE task_id=? AND session=?", taskId,session).toArray()[0];
      if (task.session !== session || !turn || turn.device_id !== device || (turn.muse_message && turn.muse_message !== id)
          || this.store.sql.exec(`SELECT 1 FROM native_turns WHERE session=? AND muse_message=? AND task_id!=? LIMIT 1`, session,id,taskId).toArray().length) {
        if (!this.turns.hasReceipt(taskId)) {
          this.store.sql.exec("UPDATE tasks SET state='unknown' WHERE id=? AND state IN ('submitting','submitted')", taskId);
          this.turns.uncertain(taskId);
        }
        return false;
      }
      // An ACK is tied to the exact request stream; it never moves the history cursor.
      this.recordInput(task, device, id, 0, {}, "gadget_ack");
      return this.flushGadgetReplies(binding, owner, id);
    });
  }

  private gadgetParentKnown(session: string, parent: string) {
    return this.store.sql.exec(`SELECT task_id id FROM native_turns WHERE session=? AND muse_message=? AND receipt_seq IS NOT NULL
      UNION SELECT turn_task_id id FROM native_reply_evidence WHERE session=? AND muse_reply=? LIMIT 2`,
      session,parent,session,parent).toArray().length === 1;
  }

  private gadgetReplyText(payload: Record<string, unknown>, id: string): string {
    if (typeof payload.display_text === "string") return payload.display_text;
    if (typeof payload.transcript === "string") return payload.transcript;
    const messages = object(payload.transcript).messages;
    if (Array.isArray(messages)) {
      const msg = messages.map(object).find((candidate) => candidate.id === id && candidate.role === "assistant");
      if (msg && Array.isArray(msg.content)) {
        const text = msg.content.map(object).filter((item) => item.type === "text").map((item) => string(item.text)).join("\n");
        if (text) return text;
      }
    }
    return string(payload.content);
  }

  private flushGadgetReplies(binding: NativeSession, owner: MuseOwner, parent: string): boolean {
    const cutoff = Date.now() - GADGET_PENDING_TTL_MS;
    const parents = [parent];
    let produced = false;
    for (let i = 0; i < parents.length && i <= GADGET_PENDING_LIMIT; i++) {
      const rows = this.store.sql.exec<{ message: string; event: string }>(`SELECT message,event FROM native_gadget_early_final
        WHERE session=? AND parent=? AND observed_at>=? ORDER BY observed_at,message`, binding.session,parents[i],cutoff).toArray();
      for (const row of rows) {
        this.store.sql.exec("DELETE FROM native_gadget_early_final WHERE session=? AND message=?", binding.session,row.message);
        const event = JSON.parse(row.event) as HistoryEvent;
        if (this.acceptAssistant(binding, owner, row.message, event)) produced = true;
        if (this.gadgetParentKnown(binding.session, row.message)) parents.push(row.message);
      }
    }
    return produced;
  }

  /** Device subscriptions do not prove history is complete. Persist only exact
   * receipts or final outputs linked to a known input on the pinned session. */
  captureGadgetEvent(session: string, owner: MuseOwner, record: Record<string, unknown>): boolean {
    const binding = this.session(session);
    const envelope = object(record.payload);
    const name = string(record.event);
    if (!binding || binding.muse_account !== owner.account || binding.muse_vm !== owner.vm
        || envelope.session_id !== session) return false;
    const message = object(envelope.message);
    if (message.session_id !== undefined && message.session_id !== session) return false;
    const payload = { ...envelope, ...message };
    const identity = string(payload.message_id) || string(payload.id) || string(record.message_id);
    if (!identity || identity.length > 512) return false;
    const seq = payload.seq ?? record.seq;
    const event: HistoryEvent = { event_name: name, message_id: identity, payload,
      seq: typeof seq === "number" && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0 };
    if (name === "message.user" || name === "delta.message_done" && payload.role === "user") {
      if (payload.role && payload.role !== "user") return false;
      event.event_name = "message.user";
      const candidates = this.receiptInputs(session);
      return this.commit(() => {
        if (!this.confirmInputs([event], candidates, 0, 0, true)) return false;
        if (this.gadgetParentKnown(session, identity)) this.flushGadgetReplies(binding, owner, identity);
        return true;
      });
    }
    if (name !== "delta.message_done" && name !== "message.assistant") return false;
    // A live "done" event is message finality, not turn finality or delivery.
    if (payload.role && payload.role !== "assistant") return false;
    if (payload.display_text_ready === false) return false;
    const status = string(payload.status);
    if (name !== "delta.message_done" && !FINAL_ASSISTANT_STATES.has(status)) return false;
    const parent = explicitReplyParent(identity, event);
    const text = this.gadgetReplyText(payload, identity);
    if (!parent || parent.length > 512 || !text || text.length > GADGET_REPLY_MAX_BYTES
        || new TextEncoder().encode(text).length > GADGET_REPLY_MAX_BYTES) return false;
    event.event_name = "message.assistant";
    event.payload = { display_text: text, reply_to_message_id: parent,
      status: FINAL_ASSISTANT_STATES.has(status) ? status : "completed",
      display_text_updated_at_ms: payload.display_text_updated_at_ms };
    return this.commit(() => {
      if (this.gadgetParentKnown(session, parent)) {
        this.store.sql.exec("DELETE FROM native_gadget_early_final WHERE session=? AND message=?", session,identity);
        const produced = this.acceptAssistant(binding, owner, identity, event);
        return (this.gadgetParentKnown(session, identity) && this.flushGadgetReplies(binding, owner, identity)) || produced;
      }
      const now = Date.now();
      // Buffer only while a recent request can still supply evidence, never
      // indefinitely and never advance the durable history cursor from live seq.
      if (!this.store.sql.exec(`SELECT 1 FROM native_turns WHERE session=? AND receipt_seq IS NULL
        AND input_at>=? LIMIT 1`, session,now-GADGET_PENDING_TTL_MS).toArray().length) return false;
      this.store.sql.exec("DELETE FROM native_gadget_early_final WHERE observed_at<?", now-GADGET_PENDING_TTL_MS);
      this.store.sql.exec(`INSERT OR IGNORE INTO native_gadget_early_final VALUES (?,?,?,?,?)`,
        session,identity,parent,JSON.stringify(event),now);
      this.store.sql.exec(`DELETE FROM native_gadget_early_final WHERE session=? AND message IN
        (SELECT message FROM native_gadget_early_final WHERE session=? ORDER BY observed_at DESC,message DESC LIMIT -1 OFFSET ?)`,
        session,session,GADGET_PENDING_LIMIT);
      return false;
    });
  }

  private assistantIdentity(event: HistoryEvent) {
    return string(event.message_id) || string(object(event.payload).message_id);
  }

  private acceptAssistant(binding: NativeSession, owner: MuseOwner, identity: string, event: HistoryEvent) {
    const payload = object(event.payload);
    const id = "native:" + binding.session + ":" + identity;
    if (!FINAL_ASSISTANT_STATES.has(string(payload.status)) || payload.display_text_ready === false) {
      this.store.sql.exec(`INSERT INTO native_pending_assistant(session,message,seq)
        SELECT ?,?,? WHERE NOT EXISTS(SELECT 1 FROM tasks WHERE message_id=? AND conversation=?)
        ON CONFLICT(session,message) DO UPDATE SET seq=excluded.seq WHERE excluded.seq>seq`,
        binding.session, identity, event.seq, id, binding.conversation);
      return false;
    }

    this.store.sql.exec("DELETE FROM native_pending_assistant WHERE session=? AND message=?", binding.session, identity);
    const text = string(payload.display_text) || string(payload.content);
    if (!text) return false;
    const { text: reply, files } = extractOutboundFiles(text);
    return this.queueOutput(binding, owner, identity, event, reply ? channelReply(reply) : (files.length ? "" : channelReply(text)), files);
  }

  private queueOutput(binding: NativeSession, owner: MuseOwner, identity: string, event: HistoryEvent, reply: string, files: string[]) {
    const payload = object(event.payload);
    const rows = this.store.sql.exec<Task>(`INSERT OR IGNORE INTO tasks(message_id,route,conversation,generation,text,state,session,baseline,created_at)
      VALUES (?,?,?,?,?,'queued',?,?,?) RETURNING *`, "native:" + binding.session + ":" + identity, binding.route, binding.conversation,
      binding.generation, string(payload.display_text) || string(payload.content), binding.session, event.seq, Date.now()).toArray();
    const [task] = rows;
    if (!task) {
      if (event.event_name === "message.assistant") {
        const prior = this.store.sql.exec<{ id:number }>("SELECT id FROM tasks WHERE message_id=? AND conversation=?",
          "native:" + binding.session + ":" + identity, binding.conversation).toArray()[0];
        if (prior) this.turns.linkReply(binding.session, identity, event, prior.id);
      }
      return false;
    }
    this.store.complete(task, reply);
    if (event.event_name === "message.assistant") this.turns.linkReply(binding.session, identity, event, task.id);
    if (files.length) this.store.setOutboundFiles(task.id, files, owner);
    this.store.set("native-output:" + task.id, { message_id: identity,
      muse_completed_at: typeof payload.display_text_updated_at_ms === "number" ? payload.display_text_updated_at_ms : null,
      captured_at: Date.now() });
    return true;
  }

  /** Read the original sequence again to catch a reply finalized in place. Other messages can pass it. */
  private async recheckAssistant(binding: NativeSession, owner: MuseOwner, pending: PendingAssistant[]) {
    let produced = false;
    for (const { message, seq } of pending) {
      const stillPending = () => this.store.sql.exec<PendingAssistant>(
        "SELECT message,seq FROM native_pending_assistant WHERE session=? AND message=?", binding.session, message).toArray()[0];
      if (stillPending()?.seq !== seq) continue;
      this.store.sql.exec("UPDATE native_pending_assistant SET checked_at=? WHERE session=? AND message=?", Date.now(), binding.session, message);
      const { events } = await this.historyPage(binding.session, owner, seq - 1, 1);
      const event = events[0];
      if (!event || event.seq !== seq || event.event_name !== "message.assistant" || this.assistantIdentity(event) !== message) continue;
      this.commit(() => {
        if (stillPending()?.seq === seq && this.acceptAssistant(binding, owner, message, event)) produced = true;
      });
    }
    return produced;
  }

  private receiptInputs(session: string, includeSubmitted = true): Map<string, ReceiptInput> {
    const candidates = this.turns.candidateInputs(session, includeSubmitted);
    const inputs = new Map<string, ReceiptInput>();
    for (const task of candidates) {
      if (task.device_id) inputs.set(task.device_id, { task, after: this.store.get<number>("native-receipt-cursor:" + task.id) ?? task.baseline });
    }
    return inputs;
  }

  private recordInput(task: Task, device: string, id: string, seq: number, payload: Record<string, unknown>,
    source: "history" | "gadget_subscription" | "gadget_ack") {
    const receipt = this.store.get<Record<string, unknown>>("native-input:" + task.id) ?? {};
    if (!receipt.confirmed_at) {
      this.store.set("native-input:" + task.id, { ...receipt, confirmed_at: Date.now(), source,
        event_seq: source === "history" ? seq : null,
        muse_input_at: typeof payload.display_text_updated_at_ms === "number" ? payload.display_text_updated_at_ms : null });
    }
    this.turns.receive(task, device, source === "history" ? seq : 0, id);
    if (task.state === "unknown" || task.state === "submitting") {
      this.store.sql.exec("UPDATE tasks SET state='submitted' WHERE id=? AND state IN ('unknown','submitting')", task.id);
      this.store.sql.exec("DELETE FROM metadata WHERE key=?", "native-receipt-cursor:" + task.id);
    }
  }

  private confirmInputs(events: HistoryEvent[], inputs: Map<string, ReceiptInput>, from: number, through: number, live = false): boolean {
    let confirmed = false;
    for (const event of events) {
      if (event.event_name !== "message.user") continue;
      const payload = object(event.payload);
      const device = string(object(payload.metadata).client_device_id) || string(object(payload.chat_context).device_id);
      const input = inputs.get(device);
      if (!input || (!live && event.seq <= input.task.baseline)) continue;
      const { task } = input;
      const text = string(payload.display_text);
      if (text !== task.text && payload.content !== task.text && !text.includes(task.text)
          && !(task.text === "[图片]" && text.includes("[已附图片"))) continue;
      this.recordInput(task, device, string(event.message_id) || string(payload.message_id), event.seq, payload,
        live ? "gadget_subscription" : "history");
      inputs.delete(device);
      confirmed = true;
    }
    if (live) return confirmed; // Subscription seq is not a durable history cursor.
    for (const { task, after } of inputs.values()) {
      if (task.state === "unknown" && after >= from && after < through) {
        this.store.set("native-receipt-cursor:" + task.id, through);
      }
    }
    return confirmed;
  }

  /** Legacy unknown sends may start before the output cursor. Scan that interval without moving the output cursor. */
  private async reconcileEarlierInputs(binding: NativeSession, owner: MuseOwner, until: number) {
    const inputs = this.receiptInputs(binding.session, false);
    let after = until;
    for (const input of inputs.values()) after = Math.min(after, input.after);
    if (after >= until) return;
    const { events, more } = await this.historyPage(binding.session, owner, after);
    const through = more ? Math.min(until, events.at(-1)!.seq) : until;
    this.commit(() => this.confirmInputs(events.filter((event) => event.seq <= until), inputs, after, through));
  }

  runnerCheckDue(session: string, now = Date.now(), minInterval = 15_000): boolean {
    const check = this.runnerChecks.get(session);
    return !check || !check.running && now - check.at >= minInterval;
  }

  /** Observe real Muse state without letting history availability gate it. */
  async refreshActivity(binding: NativeSession, historyMissing = false): Promise<boolean> {
    if (this.runnerChecks.get(binding.session)?.running) return false;
    const attempt = { at: Date.now(), running: true };
    if (this.runnerChecks.size >= 256) {
      for (const [id, check] of this.runnerChecks) {
        if (!check.running && attempt.at - check.at >= 5 * 60_000) this.runnerChecks.delete(id);
      }
    }
    this.runnerChecks.set(binding.session, attempt);
    try { return await this.readRunner(binding, historyMissing); }
    finally { attempt.running = false; }
  }

  private async readRunner(binding: NativeSession, historyMissing: boolean): Promise<boolean> {
    const epoch = this.turns.stamp(binding.session);
    const owner = await this.resolveOwner(binding.session);
    let status;
    try {
      status = await this.rpc((client) => client.call("/api/session/list/" + encodeURIComponent(binding.session), 0), owner);
    } catch (error) {
      if (!historyMissing || !isMissingMuseSession(error)) throw error;
      this.commit(() => {
        const current = this.session(binding.session);
        if (!current || current.route !== binding.route || this.turns.stamp(binding.session) !== epoch
            || this.turns.newWork(binding.session)) return;
        // Both pinned read APIs report missing. Preserve the cursor and
        // any unresolved input; this is not proof a turn completed.
        this.turns.observeMissing(binding.session, epoch);
        this.store.sql.exec("UPDATE native_sessions SET history_retry_at=MAX(history_retry_at,?) WHERE session=? AND route=?",
          Date.now() + MISSING_HISTORY_RETRY_MS, binding.session, binding.route);
      });
      return false;
    }
    let firstTerminal = false;
    this.commit(() => {
      const current = this.session(binding.session);
      if (!current || current.route !== binding.route || this.turns.stamp(binding.session) !== epoch) return;
      const hadTerminal = this.turns.terminalObserved(binding.session);
      const runner = this.turns.observe(binding.session, epoch, status);
      if (runner === "terminal") {
        firstTerminal = !hadTerminal;
        // Maintain the legacy column for older versions, but never use it to assert live work.
        this.store.sql.exec("UPDATE native_sessions SET awaiting=0 WHERE session=? AND route=? AND awaiting=1",
          binding.session, binding.route);
      }
    });
    return firstTerminal;
  }
}
