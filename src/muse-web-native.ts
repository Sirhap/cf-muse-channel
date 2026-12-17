import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { authorized, json } from "./http";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_GADGET_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "./managed/muse-owner";
import { boundedJson, object, string } from "./managed/protocol";
import { explicitReplyParent } from "./managed/turns";
import { MuseRpc } from "./noise";
import { formatMuseAssistantText } from "./openai-muse-widgets";

interface MuseWebBindings extends Env {
  MUSE_WEB_NATIVE?: DurableObjectNamespace<MuseWebNativeState>;
  MUSE_WEB_NATIVE_ACCOUNT?: string;
  MUSE_WEB_NATIVE_KEY?: string;
  MUSE_WEB_NATIVE_ENABLED?: string;
  MANAGED_DEMO_KEY?: string;
}
type Binding = { account: string; vm: string; session: string; cursor: number }
type IntentState = "accepted" | "submitting" | "submitted" | "unknown";
type Intent = { id: string; text: string; state: IntentState; node: string }
interface BridgeRpc {
  call(path: string, service?: number, method?: string, body?: unknown, timeout?: number): Promise<unknown>;
  open(path: string, service?: number, method?: string, body?: unknown): Promise<number>;
  close(): void;
}

const ROUTE = "standalone-web-direct-v2";
export const MUSE_WEB_COOKIE_ONLY = "X-Muse-Internal-Web-Cookie-Only";
const ID = /^[A-Za-z0-9._:-]{1,180}$/;
const SECRET = /^[a-f0-9]{64}$/;
const FINAL = new Set(["completed", "complete", "succeeded"]);
const FAILED = new Set(["failed", "error", "cancelled", "canceled"]);
const STATUS_PREFIX = "cf-web-status:";
const WINDOW = 10 * 60_000;
const POLL_MS = 15_000;
const FAILURE_BACKOFF_MS = 30_000;
const MANUAL_REFRESH_MS = 120_000;
const PAGE = 24;
const HISTORY_PAGE = 12;
const MAX_TEXT_BYTES = 16_000;
const MAX_EVENT_TEXT_UNITS = 4_096;
const MAX_DAILY = 5;
const MAX_MANUAL_DAILY = 5;
const OPEN_TIMEOUT_MS = 12_000;
const encoder = new TextEncoder();

function validSetup(env: MuseWebBindings): boolean {
  return env.MUSE_WEB_NATIVE_ENABLED === "true" && !!env.MUSE_WEB_NATIVE
    && ID.test(env.MUSE_WEB_NATIVE_ACCOUNT ?? "") && SECRET.test(env.MUSE_WEB_NATIVE_KEY ?? "")
    && ![env.DEMO_KEY, env.MANAGED_DEMO_KEY, env.MUSE_ADMIN_KEY, env.MUSE_CHAT_API_KEY].includes(env.MUSE_WEB_NATIVE_KEY!);
}

function response(value: unknown, status = 200) {
  return json(value, status);
}

const error = (code: string, status: number) => response({ error: code }, status);

/** Dedicated private service-binding entrypoint; the Worker's default fetch never routes here. */
export class MuseWebNative extends WorkerEntrypoint<MuseWebBindings> {
  async fetch(request: Request): Promise<Response> {
    if (!validSetup(this.env)) return error("muse_web_disabled", 404);
    const url = new URL(request.url);
    if (url.origin !== "https://internal") return error("not_found", 404);
    if (!await authorized(request, this.env.MUSE_WEB_NATIVE_KEY!)) return error("unauthorized", 401);
    if ((url.pathname !== "/message" || request.method !== "POST" || url.search)
      && (url.pathname !== "/events" || request.method !== "GET")) return error("not_found", 404);
    try { return await this.env.MUSE_WEB_NATIVE!.getByName(ROUTE).fetch(request); }
    catch { return error("muse_web_unavailable", 503); }
  }
}

function parsePage(raw: unknown, session: string, cursor: number, limit: number) {
  const page = object(raw);
  if (!Array.isArray(page.chat_events) || typeof page.has_more !== "boolean" || page.chat_events.length > limit
    || (page.has_more && !page.chat_events.length)) throw new Error("invalid_history_page");
  let next = cursor;
  const rows = page.chat_events.map(object).sort((a, b) => Number(a.seq) - Number(b.seq));
  for (const row of rows) {
    const seq = row.seq;
    const source = object(row.payload).session_id ?? row.session_id;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= next
      || (source !== undefined && source !== session)) throw new Error("invalid_history_row");
    next = seq;
  }
  return { rows, next, more: page.has_more };
}

function extractAckNode(row: Record<string, unknown>): string {
  const payload = object(row.payload);
  return string(object(payload.metadata).client_device_id) || string(object(payload.chat_context).device_id);
}

function assistantText(row: Record<string, unknown>): string {
  const payload = object(row.payload);
  if (payload.role && payload.role !== "assistant") return "";
  if (!FINAL.has(string(payload.status)) || payload.display_text_ready === false) return "";
  const text = string(payload.display_text) || string(row.display_text) || string(payload.content);
  if (!text) return "";
  const rawPreview = text.slice(0, MAX_EVENT_TEXT_UNITS * 2);
  const formatted = formatMuseAssistantText(rawPreview, payload.widgets ?? object(payload.message).widgets, true);
  if (formatted.length <= MAX_EVENT_TEXT_UNITS && text.length === rawPreview.length) return formatted;
  const suffix = "\n（回复过长，已截断）";
  const prefix = formatted.slice(0, MAX_EVENT_TEXT_UNITS - suffix.length).replace(/[\uD800-\uDBFF]$/, "");
  return prefix + suffix;
}

export class MuseWebNativeState extends DurableObject<MuseWebBindings> {
  private readonly sql: SqlStorage;
  private busy = false;
  private alarmWrite: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: MuseWebBindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS bridge_binding(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,vm TEXT NOT NULL,session TEXT NOT NULL,cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_meta(key TEXT PRIMARY KEY,value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_intent(intent_seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,text TEXT NOT NULL,state TEXT NOT NULL,node TEXT UNIQUE NOT NULL,upstream_id TEXT UNIQUE,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_event(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,text TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS bridge_pending(id TEXT PRIMARY KEY,seq INTEGER NOT NULL,checked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS bridge_delivery_ids(id TEXT PRIMARY KEY,intent TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS bridge_delivery_by_intent ON bridge_delivery_ids(intent);
      UPDATE bridge_intent SET state='unknown' WHERE state='submitting';`);
  }

  private meta(key: string): number {
    return this.sql.exec<{ value: number }>("SELECT value FROM bridge_meta WHERE key=?", key).toArray()[0]?.value ?? 0;
  }

  private setMeta(key: string, value: number) {
    this.sql.exec("INSERT INTO bridge_meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, value);
  }

  async fetch(request: Request): Promise<Response> {
    if (!validSetup(this.env)) return error("muse_web_disabled", 404);
    if (!await authorized(request, this.env.MUSE_WEB_NATIVE_KEY!)) return error("unauthorized", 401);
    const url = new URL(request.url);
    if (url.origin !== "https://internal") return error("not_found", 404);
    if (url.pathname === "/events" && request.method === "GET") {
      const after = url.searchParams.get("after") ?? "0";
      const refresh = url.searchParams.get("refresh");
      if ([...url.searchParams.keys()].some(key => key !== "after" && key !== "refresh")
        || url.searchParams.getAll("after").length > 1 || url.searchParams.getAll("refresh").length > 1
        || (refresh !== null && refresh !== "1") || !/^(0|[1-9][0-9]*)$/.test(after)
        || !Number.isSafeInteger(Number(after))) return error("invalid_cursor", 400);
      // Routine event reads never wake an idle upstream. A user-initiated reopen
      // can request one bounded history pass every two minutes, for an existing
      // binding only; this never starts a session, sends text or arms a loop.
      const bound = this.binding();
      if (bound && bound.account !== this.env.MUSE_WEB_NATIVE_ACCOUNT) return error("muse_owner_mismatch", 409);
      const day = Math.floor(Date.now() / 86_400_000);
      const manualCount = this.meta("manual_day") === day ? this.meta("manual_count") : 0;
      if (refresh === "1" && manualCount < MAX_MANUAL_DAILY && bound?.account === this.env.MUSE_WEB_NATIVE_ACCOUNT && bound && bound.cursor >= 0
        && this.meta("active_until") <= Date.now() && this.meta("manual_after") <= Date.now()) {
        this.ctx.storage.transactionSync(() => {
          this.setMeta("manual_after", Date.now() + MANUAL_REFRESH_MS);
          this.setMeta("manual_pending", 1);
          this.setMeta("manual_day", day);
          this.setMeta("manual_count", manualCount + 1);
        });
        await this.wake(100);
      }
      const items = this.sql.exec<{ seq: number; id: string; text: string }>(
        "SELECT seq,id,text FROM bridge_event WHERE seq>? ORDER BY seq LIMIT ?", Number(after), PAGE,
      ).toArray();
      if (after !== "9007199254740991") return response({ items, next: items.at(-1)?.seq ?? Number(after) });
      const info = this.sql.exec("SELECT state FROM bridge_intent ORDER BY intent_seq DESC LIMIT 1").toArray()[0];
      const health = { intent: info?.state ?? "empty", bound: !!bound, baseline: !!bound && bound.cursor >= 0, cursor: !!bound && bound.cursor > 0, step: this.meta("reviewed_direct_v3") || this.meta("web_step"), pending: !!this.sql.exec("SELECT 1 FROM bridge_pending LIMIT 1").toArray().length };
      return response({ items, next: items.at(-1)?.seq ?? Number(after), health });
    }
    if (url.pathname !== "/message" || request.method !== "POST" || url.search) return error("not_found", 404);
    if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) return error("json_required", 415);
    let input: Record<string, unknown>;
    try { input = object(await boundedJson(new Response(request.body), 100_000)); }
    catch { return error("invalid_message", 400); }
    const id = string(input.id), text = string(input.text);
    if (Object.keys(input).some(key => key !== "id" && key !== "text") || !ID.test(id) || !text.trim()
      || encoder.encode(text).length > MAX_TEXT_BYTES) return error("invalid_message", 400);
    const binding = this.binding();
    if (binding && binding.account !== this.env.MUSE_WEB_NATIVE_ACCOUNT) return error("muse_owner_mismatch", 409);
    if (!binding && this.meta("creating")) return error("muse_web_session_unknown", 503);
    const previous = this.sql.exec<Intent>("SELECT id,text,state,node FROM bridge_intent WHERE id=?", id).toArray()[0];
    if (previous) {
      if (previous.text !== text) return error("idempotency_key_conflict", 409);
      if (previous.state === "accepted" && this.meta("active_until") > Date.now()) await this.wake(100);
      return response({ id, state: previous.state }, 202);
    }
    const now = Date.now();
    const queued = this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM bridge_intent WHERE state='accepted'").one().n;
    const day = Math.floor(now / 86_400_000);
    const count = this.meta("day") === day ? this.meta("day_count") : 0;
    if (queued >= 12 || count >= MAX_DAILY) return error("muse_web_limit", 429);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO bridge_intent(id,text,state,node,created) VALUES(?,?,'accepted',?,?)", id, text, "cf-web-" + crypto.randomUUID(), now);
      this.setMeta("day", day);
      this.setMeta("day_count", count + 1);
      this.setMeta("active_until", now + WINDOW);
    });
    await this.wake(100);
    return response({ id, state: "accepted" }, 202);
  }

  private binding() {
    return this.sql.exec<Binding>("SELECT account,vm,session,cursor FROM bridge_binding WHERE id=1").toArray()[0];
  }

  private wake(delay: number) {
    const want = Date.now() + delay;
    const write = this.alarmWrite.then(async () => {
      const current = await this.ctx.storage.getAlarm();
      const due = Math.max(Date.now(), want);
      if (current === null || current > due) await this.ctx.storage.setAlarm(due);
    });
    this.alarmWrite = write.catch(() => {});
    return write;
  }

  protected async connectUpstream(account: string, pinnedVm?: string): Promise<{ rpc: BridgeRpc; vm: string }> {
    const headers = new Headers({ Upgrade: "websocket", [MUSE_ACCOUNT_HEADER]: account, [MUSE_WEB_COOKIE_ONLY]: "1" });
    if (pinnedVm) headers.set(MUSE_VM_HEADER, pinnedVm);
    const upstream = await this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID)
      .fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, { headers, signal: AbortSignal.timeout(OPEN_TIMEOUT_MS) }));
    this.setMeta("web_step", upstream.status);
    const vm = upstream.headers.get(MUSE_VM_HEADER) ?? "";
    if (upstream.status !== 101 || !upstream.webSocket || !vm || upstream.headers.get(MUSE_ACCOUNT_HEADER) !== account
      || (pinnedVm && vm !== pinnedVm) || upstream.headers.has(MUSE_GADGET_HEADER)) {
      if (upstream.webSocket) {
        upstream.webSocket.accept();
        upstream.webSocket.close(1000, "scope mismatch");
      }
      throw new Error("muse_connection_unavailable");
    }
    return { vm, rpc: await MuseRpc.connect(upstream.webSocket) };
  }

  async alarm() {
    if (this.busy || !validSetup(this.env)) return;
    const active = this.meta("active_until") > Date.now();
    const manual = Boolean(this.meta("manual_pending"));
    if (manual) this.setMeta("manual_pending", 0);
    if (!active) {
      this.expire();
      if (!manual) return;
    }
    const account = this.env.MUSE_WEB_NATIVE_ACCOUNT!;
    const bound = this.binding();
    if (bound && bound.account !== account) return;
    if (!bound && (!active || this.meta("creating"))) {
      if (this.meta("creating")) this.expire("Muse 专用会话未确认创建，未发送这条消息。请先检查连接状态。");
      return;
    }
    this.busy = true;
    let next = POLL_MS;
    let rpc: BridgeRpc | undefined;
    try {
      this.setMeta("web_step", 1);
      const connected = await this.connectUpstream(account, bound?.vm);
      rpc = connected.rpc;
      if (active && !manual && this.meta("active_until") <= Date.now()) return;
      this.setMeta("web_step", 2);
      let binding = bound ?? await this.createBinding(rpc, account, connected.vm);
      this.setMeta("web_step", 3);
      if (binding.cursor === -1) binding = await this.baseline(rpc, binding);
      if (active && this.meta("active_until") > Date.now()) await this.submit(rpc, binding);
      if (!manual && this.meta("active_until") <= Date.now()) return;
      this.setMeta("web_step", 4);
      const more = await this.collect(rpc, binding, manual);
      this.setMeta("web_step", 5);
      if (more || this.sql.exec("SELECT 1 FROM bridge_intent WHERE state='accepted' LIMIT 1").toArray().length) next = 100;
    } catch {
      next = FAILURE_BACKOFF_MS;
      if (!this.binding() && this.meta("creating")) {
        this.expire("Muse 专用会话未确认创建，未发送这条消息。请先检查连接状态。");
        return;
      }
    }
    finally {
      rpc?.close();
      this.busy = false;
      if (this.meta("active_until") > Date.now()) {
        await this.wake(Math.min(next, Math.max(1, this.meta("active_until") - Date.now())));
      } else {
        this.expire();
        if (this.meta("manual_pending")) await this.wake(100);
      }
    }
  }

  private async createBinding(rpc: BridgeRpc, account: string, vm: string) {
    // Creation is itself an upstream side effect. Persist uncertainty before the call
    // and never create another session automatically if the result was lost.
    if (this.meta("creating")) throw new Error("muse_session_creation_unknown");
    this.setMeta("creating", 1);
    const started = object(await rpc.call("/session/start", 0, "POST", {
      method: "/api/session/start", params: { origin: "fresh", lifecycle: "persistent", title: "CF Muse Web Chat" },
    }, 8_000));
    const session = string(started.session_id);
    if (!ID.test(session)) throw new Error("muse_session_invalid");
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO bridge_binding VALUES(1,?,?,?,-1)", account, vm, session);
      this.setMeta("creating", 0);
    });
    return this.binding()!;
  }

  private async baseline(rpc: BridgeRpc, binding: Binding) {
    const raw = object(await rpc.call("/chat/history?session_id=" + encodeURIComponent(binding.session) + "&limit=1", 0, "GET", undefined, 6_000));
    if (!Array.isArray(raw.chat_events) || raw.chat_events.length > 1) throw new Error("invalid_history_baseline");
    const row = object(raw.chat_events[0]);
    const cursor = raw.chat_events.length ? row.seq : 0;
    const session = object(row.payload).session_id ?? row.session_id;
    if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0
      || (session !== undefined && session !== binding.session)) throw new Error("invalid_history_baseline");
    this.sql.exec("UPDATE bridge_binding SET cursor=? WHERE id=1 AND cursor=-1", cursor);
    return this.binding()!;
  }

  private async submit(rpc: BridgeRpc, binding: Binding) {
    const task = this.sql.exec<Intent>("SELECT id,text,state,node FROM bridge_intent WHERE state='accepted' ORDER BY intent_seq LIMIT 1").toArray()[0];
    if (!task) return;
    this.sql.exec("UPDATE bridge_intent SET state='submitting' WHERE id=?", task.id);
    try {
      await rpc.open("/chat/stream", 0, "POST", { session_id: binding.session, node_id: task.node, capabilities: {},
        output_modality: "text", items: [{ type: "text", text: task.text }] });
      // A socket write is not an upstream receipt. Only matching durable history can mark it submitted.
    } catch {
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE bridge_intent SET state='unknown' WHERE id=?", task.id);
        this.recordStatus(task, "未能确认 Muse 是否收到这条消息。为避免重复执行，不会自动重发。");
      });
    }
  }

  private recordStatus(task: Intent, message: string) {
    this.sql.exec("INSERT OR IGNORE INTO bridge_event(id,text,created) VALUES(?,?,?)", STATUS_PREFIX + task.node, message, Date.now());
  }

  private expire(outage?: string) {
    if (!this.meta("active_until")) return;
    this.ctx.storage.transactionSync(() => {
      const pending = this.sql.exec<Intent>(`SELECT id,text,state,node FROM bridge_intent t
        WHERE t.state='accepted' OR (NOT EXISTS(SELECT 1 FROM bridge_delivery_ids WHERE intent=t.id)
          AND NOT (t.state='submitted' AND EXISTS(SELECT 1 FROM bridge_event e
            WHERE e.created>=t.created AND e.id NOT LIKE 'cf-web-status:%'
            AND NOT EXISTS(SELECT 1 FROM bridge_delivery_ids d WHERE d.id=e.id))))
        ORDER BY intent_seq DESC LIMIT 100`).toArray();
      for (const task of pending.reverse()) {
        const note = outage ?? (task.state === "accepted"
          ? "连接等待超时，这条消息未发送。"
          : task.state === "unknown"
            ? "未能确认 Muse 是否收到这条消息。为避免重复执行，不会自动重发。"
            : "Muse 暂未返回可确认的答复。可手动刷新补查，不会重新发送原消息。");
        this.recordStatus(task, note);
      }
      this.sql.exec("UPDATE bridge_intent SET state='unknown' WHERE state='accepted'");
      this.setMeta("active_until", 0);
    });
  }

  private async collect(rpc: BridgeRpc, binding: Binding, manual: boolean) {
    const path = "/chat/history?session_id=" + encodeURIComponent(binding.session);
    const call = async (cursor: number, limit: number) =>
      parsePage(await rpc.call(path + "&limit=" + limit + "&after_seq=" + cursor, 0, "GET", undefined, 6_000),
        binding.session, cursor, limit);
    // Recheck a bounded pinned page for finalized edits behind the cursor. No new stream.
    if (binding.cursor > 0 && !this.meta("reviewed_direct_v3")) {
      const prior = await call(0, 24);
      const rows = prior.rows.filter(row => Number(row.seq) <= binding.cursor);
      this.ctx.storage.transactionSync(() => {
        this.setMeta("web_anchor", 0);
        let summary = 10;
        for (const row of rows) {
          if (row.event_name === "message.user") this.handleHistory(row);
          if (row.event_name !== "message.assistant") continue;
          const payload = object(row.payload);
          const id = string(row.message_id) || string(payload.message_id);
          const parent = explicitReplyParent(id, row);
          summary = !ID.test(id) ? 11 : !parent ? 12 : !FINAL.has(string(payload.status)) ? 13 : !assistantText(row) ? 14 : 15;
          this.handleHistory(row);
        }
        if (prior.more && prior.next < binding.cursor) this.setMeta("web_anchor", 0);
        this.setMeta("reviewed_direct_v3", summary);
      });
    }
    const page = await call(binding.cursor, HISTORY_PAGE);
    if (!manual && this.meta("active_until") <= Date.now()) return false;
    const pending = this.sql.exec<{ id: string; seq: number }>("SELECT id,seq FROM bridge_pending ORDER BY checked,seq LIMIT 2").toArray();
    this.ctx.storage.transactionSync(() => {
      for (const row of page.rows) this.handleHistory(row);
      if (page.next !== binding.cursor) this.sql.exec("UPDATE bridge_binding SET cursor=? WHERE id=1", page.next);
    });
    for (const row of pending) {
      const pos = await call(row.seq - 1, 1);
      if (!manual && this.meta("active_until") <= Date.now()) break;
      const update = pos.rows[0];
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE bridge_pending SET checked=? WHERE id=?", Date.now(), row.id);
        if (update?.seq === row.seq && (string(update.message_id) || string(object(update.payload).message_id)) === row.id) this.handleHistory(update);
      });
    }
    return page.more;
  }

  private handleHistory(row: Record<string, unknown>) {
    const payload = object(row.payload);
    const id = string(row.message_id) || string(payload.message_id);
    if (row.event_name === "message.user") this.setMeta("web_anchor", 0);
    if (!ID.test(id) || id.startsWith(STATUS_PREFIX)) return;
    if (row.event_name === "message.user") {
      const node = extractAckNode(row);
      const own = node && this.sql.exec("SELECT 1 FROM bridge_intent WHERE node=? AND (upstream_id IS NULL OR upstream_id=?)", node, id).toArray().length;
      this.setMeta("web_anchor", own ? Number(row.seq) : 0);
      if (node) this.sql.exec("UPDATE OR IGNORE bridge_intent SET upstream_id=?,state='submitted' WHERE node=? AND state IN ('unknown','submitted','submitting') AND (upstream_id IS NULL OR upstream_id=?)", id, node, id);
      return;
    }
    if (row.event_name !== "message.assistant") return;
    const parent = explicitReplyParent(id, row);
    if (!parent) {
      // A dedicated Web session can have standalone bubbles. Never infer a reply parent.
      const anchor = this.meta("web_anchor");
      if (!anchor || Number(row.seq) <= anchor || [payload.reply_to_message_id, payload.parent_message_id,
        row.reply_to_message_id, row.parent_message_id].some(value => value != null && value !== "")) return;
      if (!FINAL.has(string(payload.status)) || payload.display_text_ready === false) {
        if (!FAILED.has(string(payload.status)) && this.sql.exec("SELECT 1 FROM bridge_pending LIMIT 1 OFFSET 23").toArray().length === 0)
          this.sql.exec("INSERT OR IGNORE INTO bridge_pending(id,seq) VALUES(?,?)", id, Number(row.seq));
        return;
      }
      const bubble = assistantText(row);
      if (bubble) this.sql.exec("INSERT OR IGNORE INTO bridge_event(id,text,created) VALUES(?,?,?)", id, bubble, Date.now());
      this.sql.exec("DELETE FROM bridge_pending WHERE id=?", id);
      return;
    }
    const origin = this.sql.exec<{ intent: string }>("SELECT id AS intent FROM bridge_intent WHERE upstream_id=? UNION SELECT intent FROM bridge_delivery_ids WHERE id=? LIMIT 1", parent, parent).toArray()[0]?.intent;
    if (!origin) return;
    if (FAILED.has(string(payload.status))) {
      this.sql.exec("DELETE FROM bridge_pending WHERE id=?", id);
      const task = this.sql.exec<Intent>("SELECT id,text,state,node FROM bridge_intent WHERE id=?", origin).one();
      this.recordStatus(task, "Muse 未能完成这条消息。未自动重试。");
      return;
    }
    if (!FINAL.has(string(payload.status)) || payload.display_text_ready === false) {
      if (this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM bridge_pending").one().n < 24) {
        this.sql.exec("INSERT OR IGNORE INTO bridge_pending(id,seq) VALUES(?,?)", id, Number(row.seq));
      }
      return;
    }
    this.sql.exec("DELETE FROM bridge_pending WHERE id=?", id);
    const text = assistantText(row);
    if (!text) return;
    const inserted = this.sql.exec("INSERT OR IGNORE INTO bridge_delivery_ids VALUES(?,?) RETURNING id", id, origin).toArray();
    if (inserted.length) this.sql.exec("INSERT INTO bridge_event(id,text,created) VALUES(?,?,?)", id, text, Date.now());
  }
}
