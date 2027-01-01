import { approvalSnapshot, receiverEnabled, ReceiverPool, RECEIVER_PATH } from "./idle";
import { BotHub } from "./bot-hub";
import { receiveWeixin, WecomLink, type Health } from "./gateway";
import { RECENT_TURN_MS } from "./turns";
import { ADMIN_EDITOR_HEADER, botSlotChannel, BOT_SCOPE_HEADER, type ManagedBot } from "./bots";
import { WeixinPairing, WEIXIN_PAIRING_PATH } from "./weixin-pairing";
import { DurableObject } from "cloudflare:workers";
import { json } from "../http";
import { APPROVAL_AFTER_HEADER, APPROVAL_COMMAND, APPROVAL_EVENTS_HEADER, APPROVAL_LIMIT_HEADER, MANUAL_APPROVAL_LIST,
  validApprovalId, type HeldApproval } from "../approval-policy";
import { MuseRpc } from "../noise";
import { initializeManagedTotals, managedTotals, resetSafety } from "./totals";
import { conversationId, ManagedStore, type Task, type Outbound } from "./store";
import { isMissingMuseSession, NativeConversations, type NativeSession } from "./native";
import { OutboxRelay } from "./outbox";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_COOKIE_EXPIRED_HEADER, MUSE_EXCLUDED_ACCOUNTS_HEADER, MUSE_GADGET_HEADER, MUSE_MANAGED_CHANNEL_HEADER,
  MUSE_VM_HEADER, MuseOwnerUnavailable, PRIMARY_ACCOUNT_ID, museOwnerKey,
  type MuseOwner, type MuseTarget, type MuseTransport } from "./muse-owner";
import { extractOutboundFiles, readSandboxFile, uploadWecomMedia, uploadWeixinMedia } from "./media";
import { channelReply } from "./reply";
import { assertPlatformSuccess, boundedJson, failureCode, object, PlatformRejection, string, validConfig, WEIXIN_ORIGIN, wecomFallbackTarget, wecomMessage, weixinCall, type Channel, type ChannelConfig, type FallbackOrigin, type Incoming } from "./protocol";

// Used by both authenticated Admin reads. Never serialize full configuration.
function editorConfig(cfg: ChannelConfig | null) {
  return cfg ? {
    configured: true, enabled: cfg.enabled, account: cfg.account,
    allowedSenders: cfg.allowedSenders, approvalSenders: cfg.approvalSenders,
    wecomFallbacks: cfg.wecomFallbacks, hasSecret: Boolean(cfg.secret),
  } : null;
}

const WECOM_UPLOAD_TRANSPORT_ERRORS = new Set([
  "wecom_not_connected", "platform_connection_lost", "platform_response_unknown", "platform_send_unknown",
]);
interface ApprovalSubscription {
  socket: MuseRpc;
  /** Undefined before the first snapshot, null while falling back, otherwise a bounded key. */
  pendingIds?: string | null;
}
interface Diagnostic {
  state: string;
  session: string | null;
  baseline: number;
  submitted_at: number | null;
  completed_at: number | null;
  event_received: boolean;
  owner?: MuseOwner;
}
interface MuseConnection { client: MuseRpc; owner: MuseOwner; approvalEvents: boolean; transport: MuseTransport; }
export class ManagedChannels extends DurableObject<Env> {
  private store: ManagedStore;
  private native: NativeConversations;
  private outbox: OutboxRelay;
  private muse = new Map<string, MuseConnection>();
  private museConnecting = new Map<string, Promise<MuseConnection>>();
  private museEpoch = 0;
  private readonly approvalSubscriptions = new Map<string, ApprovalSubscription>();
  private readonly wecom: WecomLink;
  private readonly hub?: BotHub;
  private lastAlarmAt?: number;
  private scheduling?: Promise<void>;
  private slotSynced = false;
  private subscriptions = new Map<string, MuseRpc>();
  private watching = new Map<string, symbol>();
  private dirtySessions = new Set<string>();
  private pendingFullScan = false;
  private lastWecomPing = 0;
  private lastOutboxSync = 0;
  private readonly socketRequests = { since: Date.now(), pool: 0, account: 0, pinned: 0, watch: 0, gadgetRetry: 0 };
  private outboxSource?: { connection: MuseConnection; expires: number };
  private eventRevision = 0;
  private pumping?: Promise<void>;
  private delivering?: Promise<void>;
  private readonly receivers?: ReceiverPool;
  private rpcInFlight = 0;
  private polling?: Promise<void>;
  private weixinPollAbort?: AbortController;
  private weixinPairing = new WeixinPairing();
  private slot: string | null;
  private health: Record<Channel, Health> = {
    weixin: { connected: false, last_ok: null, error: null },
    wecom: { connected: false, last_ok: null, error: null },
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new ManagedStore(ctx.storage.sql);
    initializeManagedTotals(ctx.storage);
    this.slot = this.store.get<string>("managed-bot-scope") ?? null;
    if (env.MOBILE?.idFromName && ctx.id.equals(env.MOBILE.idFromName("channels"))) {
      if (receiverEnabled(env)) {
        this.receivers = new ReceiverPool(ctx, () => this.config("weixin"),
          () => this.store.get<string>("weixin_cursor") ?? "", () => ctx.waitUntil(this.wakeWithin(50)));
        const last = this.receivers.lastOk();
        if (last) this.health.weixin = { connected: true, last_ok: last, error: null };
      }
      this.hub = new BotHub(this.store, env.MOBILE, () => this.listManagedBots(),
        work => ctx.waitUntil(work), delay => this.wakeWithin(delay));
    }
    this.wecom = new WecomLink((frame, config) => {
      const current = this.config("wecom");
      if (!current?.enabled || current.account !== config.account || current.secret !== config.secret) return;
      const message = wecomMessage(frame, current);
      if (message) {
        ctx.storage.transactionSync(() => this.ingest(message));
        ctx.waitUntil(this.pump());
      }
    }, code => {
      this.healthResult("wecom", code);
      ctx.waitUntil(this.wakeWithin(5000));
    });
    this.native = new NativeConversations(this.store, (operation, target, excluded, channel) => this.rpc(operation, target, excluded, channel),
      (operation) => ctx.storage.transactionSync(operation),
      (session, owner, gadgetClient) => ctx.waitUntil(this.watch(session, owner, gadgetClient).catch(() => {})),
      () => this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).managedAccountIds(),
      (receipt) => ctx.waitUntil(receipt.then((produced) => { if (produced) return this.pump(false); }).catch(() => {})));
    this.outbox = new OutboxRelay(this.store, (operation, target) => this.rpc(operation, target),
      (operation) => ctx.storage.transactionSync(operation),
      (channel, account, chat, group, allowed) => this.native.latestRoute(channel, account, chat, group, allowed),
      () => {
        const source = this.outboxSource;
        return source && source.expires > Date.now() && source.connection.client.alive
          && this.muse.get(museOwnerKey(source.connection.owner)) === source.connection ? source.connection.owner : undefined;
      });
    // A worker may have died after sending. Such tasks always require reconciliation.
    ctx.storage.sql.exec("UPDATE tasks SET state='unknown' WHERE state='submitting'");
    this.native.turns.recoverInterrupted();
    ctx.storage.sql.exec("UPDATE outbound SET state='unknown' WHERE state='sending'");
  }

  /** A slot is immutable and always locked to exactly one transport. */
  setManagedBotScope(slot: string): boolean {
    if (this.slot) return this.slot === slot;
    if (!botSlotChannel(slot) || !this.ctx.id.equals(this.env.MOBILE.idFromName(slot))) return false;
    this.store.set("managed-bot-scope", slot);
    this.slot = slot;
    return true;
  }

  listManagedBots(): ManagedBot[] {
    if (!this.ctx.id.equals(this.env.MOBILE.idFromName("channels"))) return [];
    return this.store.get<ManagedBot[]>("managed-bot-list") ?? [];
  }

  /** One watchdog RPC for both primary recovery and the bot registry. */
  async ensurePrimaryAlarmAndListBots(): Promise<ManagedBot[]> {
    try { await this.ensureAlarm(); }
    catch { console.warn(JSON.stringify({ event: "channel_alarm_watchdog_failed" })); }
    return this.listManagedBots();
  }

  claimManagedBot(bot: ManagedBot): "ok" | "duplicate_bot" | "bot_identity_immutable" | "bot_limit_reached" {
    const bots = this.listManagedBots();
    if (!this.ctx.id.equals(this.env.MOBILE.idFromName("channels")) || botSlotChannel(bot.slot) !== bot.channel) return "bot_identity_immutable";
    const sameSlot = bots.find((entry) => entry.slot === bot.slot);
    if (sameSlot) return sameSlot.account === bot.account ? "ok" : "bot_identity_immutable";
    const key = bot.account.toLowerCase();
    if (this.config(bot.channel)?.account.toLowerCase() === key
        || bots.some((entry) => entry.channel === bot.channel && entry.account.toLowerCase() === key)) return "duplicate_bot";
    if (bots.filter((entry) => entry.channel === bot.channel).length >= 20) return "bot_limit_reached";
    this.store.set("managed-bot-list", [...bots, bot]);
    return "ok";
  }

  /** Serialize read/compare/write: concurrent gateway callbacks can both read the same old alarm. */
  private async wakeWithin(delay: number) {
    const target = Date.now() + delay;
    const schedule = async () => {
      const scheduled = await this.ctx.storage.getAlarm();
      if (scheduled === null || scheduled > target) await this.ctx.storage.setAlarm(target);
    };
    const pending = this.scheduling ? this.scheduling.then(schedule, schedule) : schedule();
    this.scheduling = pending;
    try { await pending; }
    finally { if (this.scheduling === pending) this.scheduling = undefined; }
  }

  private gatewayRevision() { return this.store.get<number>("bot-gateway-revision") ?? 0; }

  /** Internal slot-to-hub registration. Never return a bot credential over the admin API. */
  async syncBotGateway(): Promise<void> {
    if (!this.slot || this.env.MANAGED_CHANNELS_ENABLED !== "true") return;
    const config = this.config(botSlotChannel(this.slot)!);
    if (!config) { this.slotSynced = true; return; }
    const revision = this.gatewayRevision();
    const registered = await this.env.MOBILE.getByName("channels").installBotGateway(
      this.slot, revision, config, this.store.get<string>("weixin_cursor") ?? "");
    this.slotSynced = registered && revision === this.gatewayRevision();
  }

  async installBotGateway(slot: string,
                          revision: number,
                          config: ChannelConfig,
                          cursor: string): Promise<boolean> {
    if (!this.hub || this.env.MANAGED_CHANNELS_ENABLED !== "true") return false;
    const warm = this.hub.get(slot, revision);
    const installed = this.hub.install(slot, revision, config, cursor);
    if (installed && config.enabled && !warm) await this.wakeWithin(100);
    return installed;
  }

  botGatewayHealth(slot: string,
                   revision: number): Health | null {
    return this.hub?.get(slot, revision)?.health ?? null;
  }

  /** The slot records/deduplicates the complete batch and cursor before the hub advances. */
  async receiveBotBatch(revision: number,
                        messages: Incoming[],
                        previous?: string,
                        next?: string): Promise<boolean> {
    if (!this.slot || this.env.MANAGED_CHANNELS_ENABLED !== "true" || revision !== this.gatewayRevision()) return false;
    const channel = botSlotChannel(this.slot)!;
    const config = this.config(channel);
    if (!config?.enabled || messages.some(m => m.channel !== channel || m.account !== config.account
      || !config.allowedSenders.includes(m.sender))) return false;
    if (channel === "weixin" && (previous !== (this.store.get<string>("weixin_cursor") ?? "") || next === undefined)) return false;
    this.ctx.storage.transactionSync(() => {
      for (const message of messages) this.ingest(message);
      if (channel === "weixin" && next !== previous) this.store.set("weixin_cursor", next);
    });
    if (messages.length) {
      await this.wakeWithin(15_000);
      this.ctx.waitUntil(this.pump(false));
    }
    return true;
  }

  async ensureBotWecom(slot: string,
                       revision: number): Promise<boolean> {
    const gateway = this.hub?.get(slot, revision);
    if (!gateway || gateway.channel !== "wecom") return false;
    await gateway.ensure();
    return true;
  }

  async sendBotFrame(slot: string,
                     revision: number,
                     value: Record<string, unknown>): Promise<Record<string, unknown>> {
    const gateway = this.hub?.get(slot, revision);
    if (!gateway || gateway.channel !== "wecom" ||
      !["aibot_send_msg", "aibot_upload_media_init", "aibot_upload_media_chunk", "aibot_upload_media_finish"].includes(string(value.cmd))) {
      throw new Error("wecom_not_connected");
    }
    return gateway.frame(value);
  }

  private async configChanged() {
    const wasReady = this.receivers?.readyVm();
    this.receivers?.reset();
    if (wasReady) this.resumeIfUncovered();
    if (this.slot) {
      this.slotSynced = false;
      this.store.set("bot-gateway-revision", this.gatewayRevision() + 1);
    }
    await this.wakeWithin(100);
    if (this.slot) {
      try { await this.syncBotGateway(); }
      catch { this.healthResult(botSlotChannel(this.slot)!, "gateway_registration_pending"); }
    }
  }

  private config(channel: Channel): ChannelConfig | null {
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM config WHERE channel=?", channel).toArray()[0];
    return row ? JSON.parse(row.value) as ChannelConfig : null;
  }

  private confirmableBubble(row: Pick<Outbound, "task_id" | "text" | "state">): boolean {
    return ["unknown", "delivered"].includes(row.state) && Boolean(row.text) && Array.from(row.text).length <= 900
      && !this.store.get<string[]>("outbound-files:" + row.task_id)?.length;
  }

  async fetch(request: Request): Promise<Response> {
    const scoped = request.headers.get(BOT_SCOPE_HEADER);
    if (scoped !== null && !this.setManagedBotScope(scoped)) return json({ error: "invalid_bot_slot" }, 409);
    const path = new URL(request.url).pathname;
    if (path === RECEIVER_PATH && this.receivers && new URL(request.url).hostname === "internal"
        && request.method === "GET" && request.headers.get("Upgrade") === "websocket") {
      if (!this.canDelegate()) return new Response(null, { status: 204 });
      const response = this.receivers.attach();
      if (response.webSocket) this.weixinPollAbort?.abort();
      return response;
    }
    if (["/channel-health", "/admin/channels", "/admin/managed/status", "/managed/push", "/admin/managed/push"].includes(path)) {
      await this.ensureAlarm();
    }
    if (path === "/admin/managed/probe-native" && ["GET", "POST"].includes(request.method)) {
      if (request.method === "POST" && !this.store.get("native-verification")) {
        if (this.env.MANAGED_CHANNELS_ENABLED !== "true") return json({ error: "native_probe_disabled" }, 409);
        this.ctx.storage.transactionSync(() => {
          const text = ["这是连续输入验证，请等我发完再回答，不执行任何其他操作。", "这是第二条补充消息。", "输入完成，请回复你已经收到连续输入。"];
          const ids = text.map((value, index) => this.store.ingest({ id: "native-probe-" + index, text: value,
            channel: "weixin", account: "isolated-native-probe", chat: "isolated-native-probe", sender: "isolated-native-probe", group: false, context: "" })!.id);
          this.store.set("native-verification", { ids, created_at: Date.now() });
        });
        await this.wakeWithin(100);
        this.ctx.waitUntil(this.pump());
      }
      const probe = this.store.get<{ ids: number[]; created_at: number }>("native-verification");
      if (!probe) return json({ state: "not_started" });
      const inputs = probe.ids.map((id) => ({ id, state: this.store.task(id).state, ...this.store.get<object>("native-input:" + id) }));
      const replies = this.ctx.storage.sql.exec<{ id: number; text: string }>("SELECT id,text FROM tasks WHERE message_id LIKE 'native:%' ORDER BY id").toArray()
        .map((row) => ({ ...row, ...this.store.get<object>("native-output:" + row.id) }));
      return json({ state: inputs.every((row) => "confirmed_at" in row) && replies.length > 0 ? "succeeded" : "awaiting_native_receipts", inputs, replies });
    }
    if ((path === "/managed/push" || path === "/admin/managed/push") && request.method === "POST") {
      return this.handlePush(request);
    }
    if (path === "/admin/managed/confirm-delivery" && request.method === "POST") {
      try {
        const body = await boundedJson(new Response(request.body), 2048);
        if (body.received !== true || !Number.isSafeInteger(body.task_id) || Number(body.task_id) <= 0 || !string(body.message_id)) return json({ error: "explicit_receipt_required" }, 400);
        const task = this.store.task(Number(body.task_id));
        if (task.message_id !== body.message_id) return json({ error: "receipt_binding_mismatch" }, 409);
        const row = this.ctx.storage.sql.exec<Outbound>("SELECT * FROM outbound WHERE task_id=?", task.id).toArray()[0];
        // A recipient's confirmation resolves a single ambiguous bubble; never resend it.
        if (!row || !this.confirmableBubble(row)) return json({ error: "delivery_not_confirmable" }, 409);
        this.ctx.storage.transactionSync(() => {
          this.store.set("outbound-receipt:" + row.id, { source: "administrator_recipient_confirmation", at: Date.now(), message_id: task.message_id });
          this.ctx.storage.sql.exec("UPDATE outbound SET state='delivered' WHERE id=?", row.id);
        });
        return json({ ok: true, task_id: task.id, source: "recipient_confirmation" });
      } catch { return json({ error: "invalid_delivery_receipt" }, 400); }
    }
    if (path === "/admin/managed/outbox/adopt" && request.method === "GET") {
      try { return json(await this.outbox.inspect()); }
      catch (error) { return json({ error: failureCode(error) }, 503); }
    }
    if (path === "/admin/managed/outbox/adopt" && request.method === "POST") {
      let body: Record<string, unknown>;
      try { body = await boundedJson(new Response(request.body), 8192); }
      catch { return json({ error: "invalid_outbox_boundary" }, 400); }
      const { channel, expected_offset: expected, offset, vm_id: vm, file_task_ids: fileTasks = [] } = body;
      const validOffset = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      if ((channel !== "weixin" && channel !== "wecom") || (expected !== null && !validOffset(expected))
          || !validOffset(offset) || typeof vm !== "string" || !vm || vm.length > 256
          || !Array.isArray(fileTasks) || fileTasks.length > 100 || fileTasks.some((id) => !validOffset(id) || id === 0)) {
        return json({ error: "invalid_outbox_boundary" }, 400);
      }
      try {
        const adopted = await this.outbox.adopt(channel, expected, offset, vm, fileTasks);
        return adopted ? json({ ok: true, channel, offset }) : json({ error: "outbox_boundary_conflict" }, 409);
      } catch (error) {
        return json({ error: failureCode(error) }, 503);
      }
    }
    if (path === "/admin/managed/connectivity" && request.method === "POST") {
      const weixin = this.config("weixin");
      const [wx, wc] = await Promise.all([
        (async () => {
          if (!weixin) return { configured: false };
          try {
            await weixinCall("getconfig", weixin, { ilink_user_id: weixin.allowedSenders[0], context_token: "",
              base_info: { channel_version: "2.4.9", bot_agent: "Muse/1.0" } });
            return { ok: true, stage: "authenticated_config_read" };
          } catch (error) { return { ok: false, error: failureCode(error) }; }
        })(),
        (async () => {
          if (this.slot && botSlotChannel(this.slot) !== "wecom") return { configured: false };
          try {
            const r = await fetch("https://openws.work.weixin.qq.com", { headers: { Upgrade: "websocket" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
            const upgraded = r.status === 101 && Boolean(r.webSocket);
            if (r.webSocket) { r.webSocket.accept(); r.webSocket.close(1000, "connectivity probe only"); }
            else await r.body?.cancel();
            return { ok: upgraded, status: r.status, stage: "upgrade_only_no_subscription" };
          } catch (error) { return { ok: false, error: failureCode(error), stage: "upgrade_only_no_subscription" }; }
        })(),
      ]);
      const result = { checked_at: Date.now(), weixin: wx, wecom: wc };
      this.store.set("connectivity", result);
      return json(result);
    }
    if (request.method === "GET" && (path === "/channel-health" || path === "/admin/channels")) {
      const states = Object.fromEntries((["weixin", "wecom"] as const).map((channel) => {
        const health = this.health[channel];
        const enabled = this.config(channel)?.enabled;
        const fresh = health.last_ok !== null && Date.now() - health.last_ok < 150000;
        const state = !enabled ? "unknown" : health.connected && fresh ? "healthy" : health.error ? "disconnected" : "stale";
        return [channel, path === "/channel-health" ? state : {
          state, observed_at: health.last_ok, valid_until: health.last_ok === null ? null : health.last_ok + 150000,
        }];
      }));
      return json(states);
    }
    if (path === "/admin/managed/probe") {
      const diagnostic = this.store.get<Diagnostic>("diagnostic");
      if (request.method === "GET") return json(diagnostic ? { ...diagnostic, owner: undefined } : { state: "not_started" });
      if (request.method === "POST") {
        if (diagnostic) return json({ ...diagnostic, owner: undefined });
        this.store.set("diagnostic", { state: "preparing", session: null, baseline: 0, submitted_at: null, completed_at: null, event_received: false } satisfies Diagnostic);
        await this.wakeWithin(100);
        return json({ state: "preparing" }, 202);
      }
    }
    if (request.method === "GET" && path === "/admin/managed/status") {
      if (this.slot) {
        const channel = botSlotChannel(this.slot)!;
        const health = await this.env.MOBILE.getByName("channels").botGatewayHealth(this.slot, this.gatewayRevision()).catch(() => null);
        if (health) this.health[channel] = health;
        else if (this.config(channel)?.enabled) this.healthResult(channel, "gateway_registration_pending");
        else this.health[channel] = { connected: false, last_ok: null, error: null };
      }
      const configurations = { weixin: this.config("weixin"), wecom: this.config("wecom") };
      return json({
        ...(request.headers.get(ADMIN_EDITOR_HEADER) === "1" ? {
          editor_configs: { weixin: editorConfig(configurations.weixin), wecom: editorConfig(configurations.wecom) },
        } : { reset_safety: resetSafety(this.ctx.storage.sql) }),
        runtime_version: "managed-20261222-receiver2",
        mode: "native",
        last_alarm_at: this.lastAlarmAt ?? this.store.get("last_alarm_at"),
        next_alarm_at: await this.ctx.storage.getAlarm(),
        last_pump_error: this.store.get("last_pump_error"),
        connectivity: this.store.get("connectivity"),
        channels: Object.fromEntries((["weixin", "wecom"] as const).map((channel) => {
          const config = configurations[channel];
          return [channel, {
            configured: Boolean(config),
            enabled: config?.enabled ?? false,
            sender_count: config?.allowedSenders.length ?? 0,
            ...this.health[channel],
          }];
        })),
        tasks: managedTotals(this.ctx.storage.sql, "tasks").toArray(),
        outbound: managedTotals(this.ctx.storage.sql, "outbound").toArray(),
        pending: this.ctx.storage.sql.exec("SELECT id,state,created_at FROM tasks WHERE state IN ('queued','submitting','running','unknown') ORDER BY id LIMIT 20").toArray(),
        recent: this.ctx.storage.sql.exec<{ id: number; state: string; channel: string; message_id: string; created_at: number }>(
          "SELECT id,state,json_extract(route,'$.channel') channel,message_id,created_at FROM tasks ORDER BY id DESC LIMIT 10").toArray()
          .map((task) => ({ ...task, error: this.store.get("task-error:" + task.id) })),
        deliveries: this.ctx.storage.sql.exec<{ id: number; task_id: number; state: string; text: string }>(
          "SELECT id,task_id,state,text FROM outbound ORDER BY id DESC LIMIT 10").toArray()
          .map(({ text, ...row }) => ({ ...row, confirmable: this.confirmableBubble({ ...row, text }), error: this.store.get("outbound-error:" + row.id),
            media_sent: this.store.get<number>("outbound-media-sent:" + row.id) ?? 0,
            media_sent_as_file: this.store.get<number>("outbound-media-fallback:" + row.id) ?? 0 })),
        native_turns: this.native.turns.counts(),
        native_sessions: { ...this.ctx.storage.sql.exec(`SELECT COUNT(*) count,COALESCE(SUM(awaiting),0) legacy_awaiting,
          COALESCE(SUM(muse_account IS NULL),0) owner_unresolved,COALESCE(SUM(history_more),0) history_backlog,
          COALESCE(SUM(history_retry_at>0 AND gadget_history_denied=0),0) history_recovery,
          COALESCE(SUM(gadget_history_denied),0) gadget_history_denied,
          (SELECT COUNT(*) FROM native_pending_assistant) pending_assistant,
          (SELECT COUNT(*) FROM native_runner_snapshot WHERE runner='missing') unavailable FROM native_sessions`).one(),
          active: this.native.turns.active() },
        last_native_error: this.ctx.storage.sql.exec<{ value: string }>(`SELECT value FROM metadata WHERE key GLOB 'native-error:*'
          ORDER BY json_extract(value,'$.at') DESC LIMIT 1`).toArray().map(({ value }) => JSON.parse(value))[0] ?? null,
        outbox_offsets: { weixin: this.outbox.offset("weixin"), wecom: this.outbox.offset("wecom") },
        outbox_sync: { weixin: this.outbox.status("weixin"), wecom: this.outbox.status("wecom") },
        weixin_receiver: this.receivers?.active() ? "worker" : "object",
        worker_approval_ready: Boolean(this.receivers?.readyVm()),
        socket_requests: this.socketRequests,
        primary_approval_subscription_ready: this.primaryApprovalSubscriptionReady(),
        scope: "text+media",
      });
    }
    if (request.method === "POST" && path === "/admin/managed/reconnect-muse") {
      this.receivers?.reset();
      this.closeMuse();
      if (this.receivers) this.resumeIfUncovered();
      await this.wakeWithin(100);
      return json({ ok: true });
    }
    if (request.method === "POST" && path === "/admin/managed/wake") {
      await this.ensureAlarm();
      await this.wakeWithin(100);
      await this.pump(true);
      return json({ ok: true, woken_at: Date.now(), outbox_offsets: { weixin: this.outbox.offset("weixin"), wecom: this.outbox.offset("wecom") } });
    }
    if (request.method === "POST" && path === "/admin/managed/toggle") {
      try {
        const body = await boundedJson(new Response(request.body), 2048);
        const channel = string(body.channel);
        if ((channel !== "weixin" && channel !== "wecom") || typeof body.enabled !== "boolean") {
          return json({ error: "invalid_toggle_payload" }, 400);
        }
        if (body.enabled && this.env.MANAGED_CHANNELS_ENABLED !== "true") {
          return json({ error: "staging_channels_disabled" }, 409);
        }
        const existing = this.config(channel);
        if (!existing) return json({ error: "channel_not_configured" }, 404);
        const updated: ChannelConfig = { ...existing, enabled: body.enabled };
        if (existing.enabled === updated.enabled) return json({ ok: true, channel, enabled: updated.enabled });
        this.ctx.storage.sql.exec("INSERT INTO config VALUES (?,?) ON CONFLICT(channel) DO UPDATE SET value=excluded.value", channel, JSON.stringify(updated));
        if (channel === "wecom" && !body.enabled) this.closeWecom();
        if (channel === "weixin" && !body.enabled) this.weixinPollAbort?.abort();
        await this.configChanged();
        if (body.enabled) this.ctx.waitUntil(this.pump());
        return json({ ok: true, channel, enabled: body.enabled });
      } catch {
        return json({ error: "invalid_toggle_payload" }, 400);
      }
    }
    if (request.method === "POST" && path === "/admin/managed/reveal") {
      let body: Record<string, unknown> = {};
      try {
        if (request.body) body = await boundedJson(new Response(request.body), 2048);
      } catch {
        body = {};
      }
      const wantSecret = body.revealSecret === true;
      const targetChannel = string(body.channel);
      if (wantSecret) {
        if (targetChannel !== "weixin" && targetChannel !== "wecom") {
          return json({ error: "invalid_channel" }, 400);
        }
        const cfg = this.config(targetChannel);
        if (!cfg) return json({ error: "channel_not_configured" }, 404);
        return new Response(JSON.stringify({ channel: targetChannel, secret: cfg.secret }), {
          status: 200,
          headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
        });
      }
      return json({ weixin: editorConfig(this.config("weixin")), wecom: editorConfig(this.config("wecom")) });
    }
    if (request.method === "POST" && path === WEIXIN_PAIRING_PATH && (!this.slot || botSlotChannel(this.slot) === "weixin")) {
      return this.weixinPairing.handle(request, () => this.config("weixin"),
        (data, previous) => this.saveChannelConfig("weixin", data, previous));
    }
    if (request.method === "POST" && (path === "/admin/managed/weixin" || path === "/admin/managed/wecom")) {
      const channel: Channel = path.endsWith("/weixin") ? "weixin" : "wecom";
      try {
        const previous = this.config(channel);
        const data = await this.readConfig(request, channel, previous);
        return await this.saveChannelConfig(channel, data, previous);
      } catch { return json({ error: "invalid_channel_configuration" }, 400); }
    }
    return json({ error: "not_found" }, 404);
  }

  private async saveChannelConfig(channel: Channel, data: ChannelConfig, previous: ChannelConfig | null) {
    if (JSON.stringify(this.config(channel)) !== JSON.stringify(previous)) return json({ error: "channel_configuration_changed" }, 409);
    if (data.enabled && this.env.MANAGED_CHANNELS_ENABLED !== "true") return json({ error: "staging_channels_disabled" }, 409);
    if (this.slot && (botSlotChannel(this.slot) !== channel || previous && previous.account !== data.account)) {
      return json({ error: "bot_identity_immutable" }, 409);
    }
    if (this.slot && data.wecomFallbacks?.length) return json({ error: "fallback_requires_default_channels" }, 409);
    if (!this.slot && this.listManagedBots().some((bot) => bot.channel === channel && bot.account.toLowerCase() === data.account.toLowerCase())) {
      return json({ error: "duplicate_bot" }, 409);
    }
    const weixinOriginChanged = channel === "weixin" && (previous?.weixinApiOrigin ?? WEIXIN_ORIGIN) !== (data.weixinApiOrigin ?? WEIXIN_ORIGIN);
    const replacing = !previous || previous.account !== data.account || previous.secret !== data.secret || weixinOriginChanged
      || JSON.stringify(previous.allowedSenders) !== JSON.stringify(data.allowedSenders) || data.initialCursor !== undefined;
    const outstanding = this.ctx.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) count FROM tasks WHERE json_extract(route,'$.channel')=? AND
      (state IN ('queued','submitting','running','unknown') OR id IN (SELECT task_id FROM outbound WHERE state NOT IN ('delivered','cancelled')))`, channel).one().count;
    const nativeActive = this.native.turns.channelBusy(channel);
    if (replacing && (outstanding || nativeActive)) return json({ error: "tasks_must_be_reconciled_before_configuration_change" }, 409);
    if (this.slot && !previous) {
      const claim = await this.env.MOBILE.getByName("channels").claimManagedBot({ slot: this.slot, channel, account: data.account });
      if (claim !== "ok") return json({ error: claim }, 409);
      if (this.config(channel)) return json({ error: "channel_configuration_changed" }, 409);
    }
    if (channel === "weixin" && (!previous || previous.account !== data.account || weixinOriginChanged || data.initialCursor !== undefined)) {
      this.store.set("weixin_cursor", data.initialCursor ?? "");
    }
    delete data.initialCursor;
    this.ctx.storage.sql.exec("INSERT INTO config VALUES (?,?) ON CONFLICT(channel) DO UPDATE SET value=excluded.value", channel, JSON.stringify(data));
    if (channel === "wecom") this.closeWecom();
    if (channel === "weixin" && (replacing || !data.enabled)) this.weixinPollAbort?.abort();
    await this.configChanged();
    return json({ ok: true, enabled: data.enabled });
  }

  private async readConfig(request: Request, channel: Channel, previous: ChannelConfig | null) {
    if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") throw new Error("json_required");
    const reader = request.body?.getReader();
    if (!reader) throw new Error("body_required");
    let size = 0;
    const decoder = new TextDecoder();
    let text = "";
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 24000) { await reader.cancel(); throw new Error("config_limit"); }
        text += decoder.decode(part.value, { stream: true });
      }
    } finally { reader.releaseLock(); }
    const raw = JSON.parse(text + decoder.decode()) as Record<string, unknown>;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      if (channel === "weixin" && !string(raw.account).trim()) {
        raw.account = previous?.account || "weixin-bot";
      }
      if (previous && !string(raw.secret)) {
        raw.secret = previous.secret;
      }
    }
    // The region comes only from the verified iLink QR flow, never from a form or API override.
    delete raw.weixinApiOrigin;
    const config = validConfig(raw);
    if (channel === "weixin" && previous?.account === config.account && previous.weixinApiOrigin) {
      config.weixinApiOrigin = previous.weixinApiOrigin;
    }
    if (channel !== "weixin" && config.wecomFallbacks !== undefined) throw new Error("invalid_channel_configuration");
    if (channel === "weixin" && config.wecomFallbacks === undefined && previous?.account === config.account
        && previous.secret === config.secret && previous.wecomFallbacks) {
      config.wecomFallbacks = previous.wecomFallbacks.filter((rule) => config.allowedSenders.includes(rule.weixinChat));
    }
    // Existing clients may omit the field. Retain only operators still allowed on the same bot.
    if (config.approvalSenders === undefined && previous?.account === config.account && previous.approvalSenders) {
      config.approvalSenders = previous.approvalSenders.filter((sender) => config.allowedSenders.includes(sender));
    }
    return config;
  }

  private async handlePush(request: Request): Promise<Response> {
    if (this.env.MANAGED_CHANNELS_ENABLED !== "true") return json({ error: "managed_channels_disabled" }, 409);
    let body: Record<string, unknown>;
    try { body = await boundedJson(new Response(request.body), 32768); }
    catch { return json({ error: "invalid_push_payload" }, 400); }
    const text = string(body.text).trim();
    const rawChannel = body.channel === undefined ? "auto" : string(body.channel);
    const rawId = body.id === undefined ? "" : string(body.id).trim();
    const rawChat = body.chat === undefined ? undefined : string(body.chat).trim();
    const rawGroup = body.group === undefined ? undefined : body.group;
    if (!text || text.length > 16000 || !["auto", "weixin", "wecom"].includes(rawChannel)
      || (body.id !== undefined && (!rawId || rawId.length > 128))
      || (body.chat !== undefined && (!rawChat || rawChat.length > 512))
      || (rawGroup !== undefined && typeof rawGroup !== "boolean")
      || (rawChannel === "weixin" && rawGroup === true)) {
      return json({ error: "invalid_push_payload" }, 400);
    }
    const admin = new URL(request.url).pathname === "/admin/managed/push";
    const pushId = rawId || crypto.randomUUID();
    const identity = "push:" + pushId;
    const intent = JSON.stringify([rawChannel, rawChat ?? null, rawGroup ?? null, text]);
    const accepted = this.ctx.storage.transactionSync(() => {
      // Resolve IDs before choosing a route so retries return the first receipt.
      const existing = this.ctx.storage.sql.exec<Task>(
        "SELECT t.* FROM tasks t JOIN outbound o ON o.task_id=t.id WHERE t.message_id=? ORDER BY t.id LIMIT 1",
        identity).toArray()[0];
      if (existing) {
        const route = JSON.parse(existing.route) as Incoming;
        const saved = this.store.get<string>("push-intent:" + existing.id);
        const conflicts = saved !== null ? saved !== intent
          : existing.text !== text || (rawChannel !== "auto" && rawChannel !== route.channel)
            || (rawChat !== undefined && rawChat !== route.chat) || (rawGroup !== undefined && rawGroup !== route.group);
        if (conflicts) return { error: "idempotency_key_conflict", status: 409 } as const;
        return { route, taskId: existing.id, deduplicated: true } as const;
      }
      const resolved = this.resolvePushRoute(rawChannel as Channel | "auto", pushId, text, rawChat, rawGroup as boolean | undefined);
      if ("error" in resolved) return resolved;
      // Only the admin form may read from a sandbox. Never infer its owner from the pool or a past /new.
      const markers = admin ? text.split(/\r?\n/).filter(line => line.trimStart().startsWith("[[FILE:")) : [];
      const content = markers.length ? extractOutboundFiles(text) : { text, files: [] };
      let owner: MuseOwner | undefined;
      if (markers.length) {
        if (content.files.length !== markers.length || content.files.some(path => /[%?#\\]/.test(path))) {
          return { error: "invalid_push_files", status: 400 } as const;
        }
        if (!rawChat) return { error: "file_recipient_required", status: 400 } as const;
        const binding = this.ctx.storage.sql.exec<{ account: string | null; vm: string | null }>(
          `SELECT n.muse_account AS account, n.muse_vm AS vm FROM conversations c
            JOIN native_sessions n ON n.conversation=c.id AND n.generation=c.generation
            WHERE c.id=?`, conversationId(resolved.route)).toArray()[0];
        if (!binding?.account || !binding.vm) return { error: "file_owner_unresolved", status: 409 } as const;
        owner = { account: binding.account, vm: binding.vm };
      }
      const created = this.store.ingest(resolved.route);
      if (!created) return { error: "idempotency_key_conflict", status: 409 } as const;
      this.store.complete(created, content.text ? channelReply(content.text) : "");
      if (owner) this.store.setOutboundFiles(created.id, content.files, owner);
      this.store.set("push-intent:" + created.id, intent);
      return { route: resolved.route, taskId: created.id, deduplicated: false } as const;
    });
    if ("error" in accepted) return json({ error: accepted.error }, accepted.status);
    const { route, taskId, deduplicated } = accepted;
    if (!deduplicated) {
      await this.deliver();
      await this.wakeWithin(15000);
    }
    const outbound = taskId
      ? this.ctx.storage.sql.exec<Outbound>("SELECT * FROM outbound WHERE task_id=?", taskId).toArray()[0]
      : undefined;
    const deliveryState = outbound?.state ?? "pending";
    return json({
      ok: deliveryState !== "unknown" && deliveryState !== "cancelled",
      id: pushId,
      task_id: taskId,
      channel: route.channel,
      ...(admin ? { chat: route.chat } : {}),
      deduplicated,
      delivery_state: deliveryState,
    }, deliveryState === "unknown" ? 502 : deliveryState === "cancelled" ? 409 : 200);
  }

  /** 解析主动推送目标渠道与合法路由；严格遵守白名单，微信自动复用最新 context_token。 */
  private resolvePushRoute(
    preferred: Channel | "auto",
    pushId: string,
    text: string,
    chat?: string,
    group?: boolean,
  ): { route: Incoming } | { error: string; status: number } {
    const pick = (channel: Channel): { route: Incoming; lastInput: number } | { error: string; status: number } => {
      const config = this.config(channel);
      if (!config?.enabled) return { error: "channel_not_enabled", status: 409 };
      if (channel === "weixin" && group === true) return { error: "invalid_push_payload", status: 400 };
      const requestedGroup = group ?? (chat === undefined ? undefined : false);
      const input = this.native.latestInbound(channel, config.account, chat, requestedGroup, config.allowedSenders);
      const recent = input?.route;
      const targetChat = chat ?? recent?.chat ?? config.allowedSenders[0];
      const targetGroup = requestedGroup ?? (recent ? Boolean(recent.group) : false);
      if (targetGroup ? !recent || channel !== "wecom" : !config.allowedSenders.includes(targetChat)) {
        return { error: "recipient_not_allowed", status: 403 };
      }
      const targetSender = recent?.sender ?? targetChat;
      const context = channel === "weixin" ? (recent?.context ?? "") : "";
      if (channel === "weixin" && !context) return { error: "weixin_context_unavailable", status: 409 };
      return {
        lastInput: input?.id ?? 0,
        route: {
          id: "push:" + pushId,
          channel,
          account: config.account,
          chat: targetChat,
          sender: targetSender,
          group: targetGroup,
          text,
          context,
        },
      };
    };
    if (preferred !== "auto") return pick(preferred);
    if (group === true) return pick("wecom");
    const wx = this.config("weixin"), wc = this.config("wecom");
    if (chat !== undefined) {
      // The same literal identifier does not identify the same person on two platforms.
      const matchesWx = wx?.allowedSenders.includes(chat) === true;
      const matchesWc = wc?.allowedSenders.includes(chat) === true;
      if (matchesWx && matchesWc) return { error: "explicit_channel_required", status: 409 };
      if (matchesWx) return pick("weixin");
      if (matchesWc) return pick("wecom");
      return { error: "recipient_not_allowed", status: 403 };
    }
    const candidates: Channel[] = [];
    if (wx?.enabled) candidates.push("weixin");
    if (wc?.enabled) candidates.push("wecom");
    if (!candidates.length) return { error: "no_push_channel_available", status: 409 };
    let best: { route: Incoming; lastInput: number } | undefined;
    let lastError: { error: string; status: number } = { error: "no_push_channel_available", status: 409 };
    for (const channel of candidates) {
      const result = pick(channel);
      if ("error" in result) lastError = result;
      else if (!best || result.lastInput > best.lastInput) best = result;
    }
    return best ?? lastError;
  }

  private requestMuseSocket(warm: boolean,
                            target: MuseTarget | undefined,
                            excluded: Set<string>,
                            gadgetOnly: boolean, channel?: Channel): Promise<Response> {
    const headers = new Headers({ Upgrade: "websocket" });
    const source = gadgetOnly ? "gadgetRetry" : !warm ? "watch" : !target ? "pool" : "vm" in target ? "pinned" : "account";
    this.socketRequests[source]++;
    if (warm) headers.set(APPROVAL_EVENTS_HEADER, "1");
    if (target) headers.set(MUSE_ACCOUNT_HEADER, target.account);
    if (target && "vm" in target) headers.set(MUSE_VM_HEADER, target.vm);
    if (excluded.size) headers.set(MUSE_EXCLUDED_ACCOUNTS_HEADER, [...excluded].join(","));
    if (gadgetOnly) headers.set(MUSE_GADGET_HEADER, "1");
    if (channel) headers.set(MUSE_MANAGED_CHANNEL_HEADER, channel);
    return this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, { headers }));
  }

  private async connectionError(response: Response,
                                target?: MuseTarget): Promise<MuseOwnerUnavailable> {
    if (response.status === 409) return new MuseOwnerUnavailable("muse_account_unavailable", target?.account);
    const detail = await boundedJson(new Response(response.body), 2048).catch(() => ({}));
    const failure = object(detail);
    if (failure.error === "no_enabled_accounts_for_channel") return new MuseOwnerUnavailable("no_enabled_accounts_for_channel");
    if (failure.error === "cookie_not_configured") return new MuseOwnerUnavailable("muse_account_unconfigured", target?.account);
    if (target && "vm" in target) {
      if (failure.error === "managed_gadget_temporary") return new MuseOwnerUnavailable("muse_gadget_retryable", target.account);
      if (failure.error === "cookie_requires_login" || (failure.stage === "/api/auth/check" && failure.upstream_status === 401)) {
        return new MuseOwnerUnavailable("muse_account_auth_expired", target.account);
      }
    }
    return new MuseOwnerUnavailable("muse_connect_failed", target?.account);
  }

  private reportHandshake(account: string,
                          ok: boolean): void {
    const report = this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).reportManagedHandshake?.(account, ok);
    if (report) this.ctx.waitUntil(report.catch(() => {}));
  }

  /** Exhaust transports for one owner before moving to another pooled account. No RPC is submitted here. */
  private async socket(warm: boolean,
                       target?: MuseTarget,
                       excludeAccount?: string, channel?: Channel): Promise<MuseConnection> {
    const excluded = new Set(excludeAccount ? [excludeAccount] : []);
    let gadgetTarget: MuseOwner | undefined;
    for (;;) {
      const candidate = gadgetTarget ?? target;
      const response = await this.requestMuseSocket(warm, candidate, excluded, Boolean(gadgetTarget), channel).catch(() =>
        new Response(null, { status: 502 }));
      if (response.status !== 101 || !response.webSocket) {
        const error = await this.connectionError(response, candidate);
        if (!gadgetTarget) throw error;
        if (target) throw new MuseOwnerUnavailable("muse_gadget_retryable", target.account);
        this.reportHandshake(gadgetTarget.account, false);
        excluded.add(gadgetTarget.account);
        gadgetTarget = undefined;
        continue;
      }
      const account = response.headers.get(MUSE_ACCOUNT_HEADER);
      const vm = response.headers.get(MUSE_VM_HEADER);
      if (!account || !vm || (candidate && (candidate.account !== account || ("vm" in candidate && candidate.vm !== vm))) || excluded.has(account)) {
        response.webSocket.accept();
        response.webSocket.close(1000, "Muse owner mismatch");
        throw new MuseOwnerUnavailable("muse_owner_mismatch");
      }
      const owner = { account, vm };
      let client: MuseRpc;
      try { client = await MuseRpc.connect(response.webSocket); }
      catch {
        if (!gadgetTarget && !response.headers.has(MUSE_GADGET_HEADER)) {
          gadgetTarget = owner;
          continue;
        }
        if (target) {
          const code = response.headers.has(MUSE_COOKIE_EXPIRED_HEADER) || "vm" in target ? "muse_gadget_retryable" : "muse_connect_failed";
          throw new MuseOwnerUnavailable(code, target.account);
        }
        this.reportHandshake(account, false);
        excluded.add(account);
        gadgetTarget = undefined;
        continue;
      }
      if (!target) this.reportHandshake(account, true);
      return { client, owner, approvalEvents: response.headers.get(APPROVAL_EVENTS_HEADER) === "1",
        transport: response.headers.has(MUSE_GADGET_HEADER) ? "gadget" : "cookie" };
    }
  }

  private closeMuse(idle = false) {
    this.museEpoch++;
    if (!idle) this.outbox.resetRetry();
    this.outboxSource = undefined;
    const sockets = new Set([...this.muse.values()].map(({ client }) => client));
    for (const sub of this.subscriptions.values()) sockets.add(sub);
    for (const account of this.approvalSubscriptions.keys()) this.dropApprovalSubscription(account);
    for (const client of sockets) client.close();
    this.muse.clear();
    this.museConnecting.clear();
    this.subscriptions.clear();
    this.watching.clear();
  }

  /** Muse can request network access after a reply. Only a matching per-input device and receipt can outlive awaiting. */
  hasPrivateApprovalTurn(thread: string, owner: MuseOwner, device?: string): boolean {
    const row = this.store.sql.exec<{ route: string }>(`SELECT t.route FROM native_sessions s
      JOIN conversations c ON c.id=s.conversation AND c.generation=s.generation AND c.session=s.session
      JOIN native_turns n ON n.session=s.session
      JOIN tasks t ON t.id=n.task_id AND t.session=s.session AND t.conversation=c.id AND t.generation=c.generation
      WHERE s.session=? AND s.muse_account=? AND s.muse_vm=? AND n.input_at>=?
        AND (? IS NULL OR n.device_id=?)
        AND ((s.awaiting=1 AND n.phase IN ('submitted','received'))
          OR (? IS NOT NULL AND n.phase IN ('received','settled') AND n.receipt_seq IS NOT NULL))
        AND t.state IN ('submitted','running')
      ORDER BY n.task_id DESC LIMIT 1`, thread, owner.account, owner.vm, Date.now() - RECENT_TURN_MS,
      device ?? null, device ?? null, device ?? null).toArray()[0];
    if (!row) return false;
    const route = JSON.parse(row.route) as Incoming;
    if (route.group !== false || (route.channel !== "weixin" && route.channel !== "wecom")) return false;
    const config = this.config(route.channel);
    return Boolean(config?.enabled && config.account === route.account && config.allowedSenders.includes(route.sender));
  }

  /** Additional bots keep their task ledgers in separate Durable Objects. */
  async ownsPrivateApproval(thread: string, owner: MuseOwner, device?: string): Promise<boolean> {
    if (this.hasPrivateApprovalTurn(thread, owner, device)) return true;
    const matches = await Promise.all(this.listManagedBots().map(({ slot }) =>
      this.env.MOBILE.getByName(slot).hasPrivateApprovalTurn(thread, owner, device)));
    return matches.some(Boolean);
  }

  /** A single RPC checks all warm Cookie subscriptions. A stream without a snapshot never qualifies. */
  approvalEventAccounts(): string[] {
    // A second live VM can be historical. Never infer full account coverage from just one VM.
    const live = new Map<string, MuseRpc | null>();
    for (const { owner, client } of this.muse.values()) {
      if (client.alive) live.set(owner.account, live.has(owner.account) ? null : client);
    }
    const ready: string[] = [];
    for (const [account, subscription] of this.approvalSubscriptions) {
      if (typeof subscription.pendingIds === "string" && live.get(account) === subscription.socket) ready.push(account);
    }
    const vm = this.receivers?.readyVm();
    if (vm && !ready.includes(PRIMARY_ACCOUNT_ID) && this.matchesPrimary(vm)) ready.push(PRIMARY_ACCOUNT_ID);
    return ready;
  }

  private matchesPrimary(vm: string) {
    return ![...this.muse.values()].some(c => c.client.alive && c.owner.account === PRIMARY_ACCOUNT_ID && c.owner.vm !== vm);
  }

  primaryApprovalSubscriptionReady(): boolean {
    return this.approvalEventAccounts().includes(PRIMARY_ACCOUNT_ID);
  }

  private invalidateApprovalSnapshot(account: string) {
    const subscription = this.approvalSubscriptions.get(account);
    if (!subscription || subscription.pendingIds === null) return;
    subscription.pendingIds = null;
    // A missing or old coordinator still performs its periodic reconciliation.
    if (account === PRIMARY_ACCOUNT_ID && this.receivers?.readyVm() && this.primaryApprovalSubscriptionReady()) return;
    const wake = this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).resumeApprovalPolling?.(account);
    if (wake) this.ctx.waitUntil(wake.catch(() => {}));
  }

  /** Invalidate before replacing a socket: its stream can finish after the replacement is installed. */
  private dropApprovalSubscription(account: string,
                                   socket?: MuseRpc) {
    const subscription = this.approvalSubscriptions.get(account);
    if (!subscription || (socket && subscription.socket !== socket)) return;
    if (typeof subscription.pendingIds === "string") this.invalidateApprovalSnapshot(account);
    this.approvalSubscriptions.delete(account);
  }

  private followApprovals(client: MuseRpc,
                          account: string) {
    const subscription: ApprovalSubscription = { socket: client };
    this.approvalSubscriptions.set(account, subscription);
    const current = () => this.approvalSubscriptions.get(account) === subscription;
    this.ctx.waitUntil(client.subscribe("/chat/subscribe", {}, (event) => {
      if (!current()) return;
      const pendingIds = approvalSnapshot(event);
      if (pendingIds === undefined) return;
      if (pendingIds === null) return this.invalidateApprovalSnapshot(account);
      if (subscription.pendingIds === pendingIds) return;
      subscription.pendingIds = pendingIds;
      if (pendingIds === "[]") return;
      this.ctx.waitUntil(this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).checkApprovalEvent(account).catch(() => {
        if (current() && subscription.pendingIds === pendingIds) this.invalidateApprovalSnapshot(account);
      }));
    }, 0).catch(() => {}).finally(() => {
      if (current()) this.dropApprovalSubscription(account, client);
    }));
  }

  private async connectMuse(target?: MuseTarget,
                            excludeAccount?: string, channel?: Channel): Promise<MuseConnection> {
    const epoch = this.museEpoch;
    const conn = await this.socket(true, target, excludeAccount, channel);
    if (epoch !== this.museEpoch) {
      conn.client.close();
      throw new MuseOwnerUnavailable("muse_connection_replaced");
    }
    const key = museOwnerKey(conn.owner);
    const previous = this.muse.get(key);
    const current = previous?.client.alive ? previous : conn;
    if (current === previous) conn.client.close();
    else {
      this.dropApprovalSubscription(conn.owner.account);
      previous?.client.close();
      this.muse.set(key, conn);
      if (conn.approvalEvents && !this.slot) this.followApprovals(conn.client, conn.owner.account);
    }
    if (current.owner.account === PRIMARY_ACCOUNT_ID) {
      // A historical session pinned to an old VM cannot establish the current primary.
      if (target && !("vm" in target)) this.outboxSource = { connection: current, expires: Date.now() + 120_000 };
      else if (this.outboxSource?.connection !== current) this.outboxSource = undefined;
    }
    return current;
  }

  /** Only session creation uses the pool. Other operations reuse an exact account connection. */
  private async rpc<T>(operation: (client: MuseRpc, owner: MuseOwner, transport?: MuseTransport) => Promise<T>,
                       target?: MuseTarget,
                       excludeAccount?: string, channel?: Channel): Promise<T> {
    let conn = target && "vm" in target ? this.muse.get(museOwnerKey(target)) : undefined;
    if (conn?.client.alive === false) {
      this.dropApprovalSubscription(conn.owner.account, conn.client);
      conn.client.close();
      this.muse.delete(museOwnerKey(conn.owner));
      conn = undefined;
    }
    if (!conn && target) {
      const key = "vm" in target ? museOwnerKey(target) : target.account;
      let pending = this.museConnecting.get(key);
      if (!pending) {
        pending = this.connectMuse(target).finally(() => {
          if (this.museConnecting.get(key) === pending) this.museConnecting.delete(key);
        });
        this.museConnecting.set(key, pending);
      }
      conn = await pending;
    }
    conn ??= await this.connectMuse(undefined, excludeAccount, channel);
    const { client, owner } = conn;
    if (target && "vm" in target && target.vm !== owner.vm) throw new MuseOwnerUnavailable("muse_owner_mismatch");
    const key = museOwnerKey(owner);
    if (this.muse.get(key) !== conn) throw new MuseOwnerUnavailable("muse_connection_replaced");
    this.rpcInFlight++;
    try { return await operation(client, owner, conn.transport); }
    catch (error) {
      if (!client.alive) {
        this.dropApprovalSubscription(owner.account, client);
        if (this.muse.get(key) === conn) this.muse.delete(key);
        client.close();
      }
      throw error;
    } finally { this.rpcInFlight--; }
  }

  private healthResult(channel: Channel, error?: string) {
    this.health[channel] = error ? { ...this.health[channel], connected: false, error }
      : { connected: true, last_ok: Date.now(), error: null };
  }

  /** 若渠道已启用或有待处理任务但持久化 alarm 丢失（例如配额超限重启后），自动补挂 alarm 自愈。 */
  async ensureAlarm(): Promise<boolean> {
    if (this.env.MANAGED_CHANNELS_ENABLED !== "true") return false;
    if (await this.ctx.storage.getAlarm() !== null) return false;
    if (this.slot) {
      const config = this.config(botSlotChannel(this.slot)!);
      if (!config) return false;
      if (!this.slotSynced) {
        try { await this.syncBotGateway(); }
        catch { await this.wakeWithin(5000); return true; }
      }
      if (this.slotSynced && !this.active() && !this.pendingDelivery()) {
        const now = Date.now();
        const idle = config.enabled ? this.native.nextIdleCheck(now) : null;
        const next = Math.min(idle ?? Infinity, this.native.nextHistoryRetry() ?? Infinity);
        if (!Number.isFinite(next)) return false;
        await this.wakeWithin(Math.max(25, next - now));
        return true;
      }
    }
    if (!this.config("weixin")?.enabled && !this.config("wecom")?.enabled && !this.active() && !this.hub?.needsAlarm()) {
      const retry = this.native.nextHistoryRetry();
      if (retry === null) return false;
      await this.wakeWithin(Math.max(25, retry - Date.now()));
      return true;
    }
    await this.wakeWithin(1000);
    return true;
  }

  async alarm() {
    if (this.env.MANAGED_CHANNELS_ENABLED !== "true") return;
    this.lastAlarmAt = Date.now();
    if (this.slot) return this.slotAlarm();
    const wecom = this.config("wecom"), weixin = this.config("weixin");
    const hosting = this.hub?.needsAlarm();
    const work = this.active() || this.pendingDelivery();
    // Schedule before I/O so an interrupted invocation has a durable recovery trigger.
    if (work || hosting || weixin?.enabled || wecom?.enabled) await this.wakeWithin(work ? 15_000 : 30_000);
    if (hosting) this.hub?.tick();
    if (!weixin?.enabled && !wecom?.enabled && !work) {
      const retry = this.native.nextHistoryRetry();
      if (retry !== null) await this.wakeWithin(Math.max(1000, retry - Date.now()));
      this.closeMuse();
      this.closeWecom();
      return;
    }
    // Start the WeChat long poll before any WeCom handshake or heartbeat can block it.
    if (this.receivers) {
      const wasReady = this.receivers.readyVm();
      if (!this.canDelegate()) this.receivers.reset();
      else this.receivers.check();
      if (wasReady && !this.receivers.readyVm()) this.resumeIfUncovered();
    }
    if (weixin?.enabled && !this.receivers?.active()) {
      if (!this.polling) {
        const controller = new AbortController();
        this.weixinPollAbort = controller;
        this.polling = this.pollWeixin(weixin, controller.signal).finally(() => {
          this.polling = undefined;
          this.weixinPollAbort = undefined;
        });
      }
      this.ctx.waitUntil(this.polling);
    }
    if (wecom?.enabled && !this.wecomDeferred()
        && (!this.wecom.connected || Date.now() - this.lastWecomPing >= 25_000)) {
      try {
        await this.ensureWecom(wecom);
        assertPlatformSuccess(await this.frame({ cmd: "ping", headers: { req_id: crypto.randomUUID() } }));
        this.lastWecomPing = Date.now();
        this.healthResult("wecom");
      } catch (error) { this.closeWecom(); this.deferWecom(failureCode(error)); }
    }
    await this.pump(true);
    this.releaseIdleMuse();
  }

  private canDelegate() {
    return this.config("weixin")?.enabled && !this.config("wecom")?.enabled && !this.hub?.needsAlarm();
  }

  private releaseIdleMuse() {
    if (!this.receivers?.active() || this.rpcInFlight || this.pumping || this.delivering || this.museConnecting.size
        || this.active() || this.pendingDelivery()) return;
    const vm = this.receivers.readyVm();
    if (this.env.AUTO_APPROVAL_ENABLED === "true" && this.env.AUTO_APPROVAL_EVENTS_ENABLED === "true"
        && (!vm || !this.matchesPrimary(vm))) return;
    if ([...this.muse.values()].some(conn => conn.owner.account !== PRIMARY_ACCOUNT_ID)) return;
    this.closeMuse(true);
  }

  private resumeIfUncovered() {
    if (this.env.AUTO_APPROVAL_ENABLED === "true" && !this.primaryApprovalSubscriptionReady()) {
      this.ctx.waitUntil(this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).resumeApprovalPolling(PRIMARY_ACCOUNT_ID).catch(() => {}));
      this.ctx.waitUntil(this.wakeWithin(100));
    }
  }

  webSocketClose(ws: WebSocket) {
    if (!this.receivers) return;
    const wasReady = ws.deserializeAttachment()?.vm;
    this.receivers.retire(ws);
    if (wasReady) this.resumeIfUncovered();
  }

  webSocketError(ws: WebSocket) { this.webSocketClose(ws); }
  webSocketMessage(ws: WebSocket) { this.webSocketClose(ws); }

  receiverSnapshot(id: string, vm?: string) {
    const covered = this.receivers?.readyVm();
    if (!this.receivers?.snapshot(id, vm)) return false;
    if (!vm || (covered && covered !== vm)) this.resumeIfUncovered();
    else this.releaseIdleMuse();
    return true;
  }

  commitReceiverBatch(id: string, messages: Incoming[], previous: string, next: string) {
    const config = this.config("weixin");
    if (!config?.enabled || !this.receivers || messages.some(m => m.channel !== "weixin"
        || m.account !== config.account || !config.allowedSenders.includes(m.sender) || m.group)) return false;
    const wasReady = this.receivers.readyVm();
    const keep = this.receivers.accept(id, previous, () => this.applyWeixinBatch(messages, previous, next));
    if (wasReady && !this.receivers.readyVm()) this.resumeIfUncovered();
    return keep;
  }

  private active() {
    const diagnostic = this.store.get<Diagnostic>("diagnostic");
    return Boolean(diagnostic && diagnostic.state !== "succeeded" && diagnostic.state !== "failed")
      || this.ctx.storage.sql.exec<{ count: number }>(`SELECT 1 FROM tasks t WHERE state IN ('queued','submitting','running','unknown')
        AND (state!='unknown' OR NOT EXISTS(SELECT 1 FROM native_sessions n
          WHERE n.session=t.session AND n.gadget_history_denied=1 AND n.history_retry_at>?)) LIMIT 1`, Date.now()).toArray().length > 0
      || this.native.needsHistoryCheck();
  }

  private pendingDelivery() {
    return this.ctx.storage.sql.exec(`SELECT 1 FROM outbound o JOIN config c ON c.channel=json_extract(o.route,'$.channel')
      WHERE o.state='pending' AND json_extract(c.value,'$.enabled')=1
        AND json_extract(c.value,'$.account')=json_extract(o.route,'$.account') LIMIT 1`).toArray().length > 0;
  }

  /** Slots own history and delivery, never idle gateway connections. Keep a durable retry during active work. */
  private async slotAlarm() {
    if (!this.slotSynced) {
      try { await this.syncBotGateway(); }
      catch { this.healthResult(botSlotChannel(this.slot!)!, "gateway_registration_pending"); }
      if (!this.slotSynced) await this.wakeWithin(5000);
    }
    const enabled = this.config(botSlotChannel(this.slot!)!)?.enabled;
    const work = this.active() || this.pendingDelivery();
    const now = Date.now();
    const idle = enabled ? this.native.nextIdleCheck(now) : null;
    if (work || idle === now) {
      // Pre-arm before I/O. Recompute from persisted cursors afterwards: a failed or
      // bounded scan can leave due sessions behind, and an early wake is not a scan.
      const recovery = work ? now + 15_000 : this.native.nextIdleCheck(now, true)!;
      await this.wakeWithin(recovery - now);
      await this.pump(true);
    }
    if (!this.active() && !this.delivering && !this.pumping) this.closeMuse();
    const after = Date.now();
    const nextIdle = enabled ? this.native.nextIdleCheck(after) : null;
    const next = Math.min(nextIdle ?? Infinity, this.native.nextHistoryRetry() ?? Infinity);
    if (Number.isFinite(next)) await this.wakeWithin(next <= after ? 15_000 : next - after);
  }

  private applyWeixinBatch(messages: Incoming[], previous: string, next: string) {
    if (messages.length || next !== previous) this.ctx.storage.transactionSync(() => {
      for (const message of messages) this.ingest(message);
      if (next !== previous) this.store.set("weixin_cursor", next);
    });
    this.healthResult("weixin");
    if (messages.length) this.ctx.waitUntil(this.pump(false));
  }

  private async pollWeixin(config: ChannelConfig, signal: AbortSignal) {
    let failed = false;
    try {
      await receiveWeixin(config, this.store.get<string>("weixin_cursor") ?? "", signal, (messages, previous, next) => {
        const current = this.config("weixin");
        if (!current?.enabled || current.account !== config.account || current.secret !== config.secret
            || (current.weixinApiOrigin ?? WEIXIN_ORIGIN) !== (config.weixinApiOrigin ?? WEIXIN_ORIGIN)) return false;
        if (signal.aborted || this.receivers?.active()) return false;
        this.applyWeixinBatch(messages, previous, next);
        return true;
      });
    } catch (error) {
      this.healthResult("weixin", failureCode(error));
      failed = true;
    }
    if (!signal.aborted) await this.wakeWithin(failed ? 3000 : 50);
  }

  private wecomDeferred() {
    return (this.store.get<number>("wecom-retry-at") ?? 0) > Date.now();
  }

  private deferWecom(code: string) {
    this.healthResult("wecom", code);
    this.store.set("wecom-retry-at", Date.now() + 15_000);
  }

  private async prepareWecomDelivery(config: ChannelConfig) {
    if (this.wecomDeferred()) return false;
    try { await this.ensureWecom(config); return true; }
    catch { this.deferWecom("gateway_connect_failed"); return false; }
  }

  private async ensureWecom(config: ChannelConfig) {
    if (!this.slot) return this.wecom.ensure(config);
    const primary = this.env.MOBILE.getByName("channels");
    const revision = this.gatewayRevision();
    if (!await primary.ensureBotWecom(this.slot, revision)) {
      await this.syncBotGateway();
      if (!await primary.ensureBotWecom(this.slot, revision)) throw new Error("wecom_not_connected");
    }
  }

  private closeWecom() { this.wecom.close(); }

  private frame(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.slot) return this.wecom.frame(value);
    return this.env.MOBILE.getByName("channels").sendBotFrame(this.slot, this.gatewayRevision(), value);
  }

  private ingest(message: Incoming) {
    const task = this.store.ingest(message);
    if (!task) return;
    // Queries and controls bypass older chat work but are persisted and deduplicated first.
    const reply = this.store.command(task);
    if (reply !== null) this.store.complete(task, reply);
  }

  private async handleApprovalCommand(task: Task): Promise<void> {
    const route = JSON.parse(task.route) as Incoming;
    const config = this.config(route.channel);
    if (!route.typedApprovalCommand || route.group || route.chat !== route.sender || !config?.enabled
      || config.account !== route.account || !config.approvalSenders?.includes(route.sender)) {
      this.store.complete(task, "审批命令仅限管理员指定的审批人员在私聊中输入。", "failed");
      return;
    }
    const [command, account = PRIMARY_ACCOUNT_ID, id, ...extra] = task.text.trim().split(/\s+/);
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(account) || extra.length
      || (!validApprovalId(id) && (command === "/approve" || id !== undefined))) {
      this.store.complete(task, "用法：/approvals [账号ID] [分页位置] 或 /approve <账号ID> <审批ID>", "failed");
      return;
    }
    const list = command === "/approvals";
    const url = list ? MANUAL_APPROVAL_LIST : `/admin/approvals/${id}/allow`;
    const headers = new Headers({ [MUSE_ACCOUNT_HEADER]: account });
    if (list) {
      headers.set(APPROVAL_LIMIT_HEADER, "5");
      if (id) headers.set(APPROVAL_AFTER_HEADER, id);
    }
    const response = await this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).fetch(new Request("https://internal" + url, {
      method: list ? "GET" : "POST", headers,
    })).catch(() => null);
    const data = await response?.json<{
      approvals?: (HeldApproval & { decision: string | null })[]; partial?: boolean; next_cursor?: string | null; state?: string; error?: string;
      mode?: string; outcome?: string;
    }>().catch(() => null);
    const permanent = command === "/approve" && data?.state === "different_mode" && data.mode === "allow_always";
    const accepted = permanent && data?.outcome === "rpc_accepted";
    let reply: string;
    if (data?.error === "account_not_found") reply = "找不到 Muse 账号 " + account + "。";
    else if (response?.ok && list && data?.approvals) {
      const items = data.approvals.filter((item) => !item.decision);
      const lines = items.map((item) => `${item.method} ${item.host}:${item.port} (${item.scheme})\n/approve ${account} ${item.id}`);
      if (data.partial) lines.push("部分详情暂时无法读取，可以重新查询本页。");
      if (validApprovalId(data.next_cursor)) lines.push(`下一页：/approvals ${account} ${data.next_cursor}`);
      reply = lines.length ? lines.join("\n\n") : "本页没有可放行的待审批请求。";
    } else if (permanent && id) {
      reply = accepted
        ? `Muse 已接受永久放行（审批 ID 前 8 位：${id.slice(0, 8)}），未重复提交。`
        : `永久放行已提交，结果待确认（审批 ID 前 8 位：${id.slice(0, 8)}）。请到 Muse 核对。`;
    } else if (id && data?.state === "rpc_accepted") {
      reply = `Muse 已接受本次放行（审批 ID 前 8 位：${id.slice(0, 8)}）。仅本条请求有效，同一网站的新请求可能需要再次审批。`;
    } else if (data?.state === "decision_unknown") reply = "放行结果待确认，请到 Muse 查看这条请求的状态。";
    else if (data?.state === "not_pending") reply = "该请求已处理、已过期或不存在。";
    else if (command === "/approve") reply = "暂时无法确认放行结果，请到管理界面或 Muse 核对。";
    else reply = "暂时无法读取待审批请求，请稍后再试。";
    this.store.complete(task, reply, response?.ok || accepted ? "succeeded" : "failed");
  }

  private async watch(session: string, owner: MuseOwner, gadgetClient?: MuseRpc) {
    if (this.watching.has(session)) return;
    const diagnostic = this.store.get<Diagnostic>("diagnostic");
    if (!this.native.turns.newWork(session) && !(diagnostic?.session === session && diagnostic.state !== "succeeded")
        && !this.ctx.storage.sql.exec("SELECT 1 FROM tasks WHERE session=? AND state IN ('queued','submitting','running','unknown') LIMIT 1",
          session).toArray().length) return;
    const attempt = Symbol(session);
    this.watching.set(session, attempt);
    let client: MuseRpc;
    let transport: MuseTransport;
    const warm = this.muse.get(museOwnerKey(owner));
    // Keep shared subscriptions alive until the owner socket closes. Once the bound is reached,
    // use a dedicated timed socket so unattended server streams cannot accumulate.
    const shared = warm?.client.alive && this.subscriptions.size < 8 ? warm : undefined;
    const ownsSocket = !gadgetClient && !shared;
    try {
      if (gadgetClient) { client = gadgetClient; transport = "gadget"; }
      else if (shared) ({ client, transport } = shared);
      else ({ client, transport } = await this.socket(false, owner));
    } catch (error) {
      if (this.watching.get(session) === attempt) this.watching.delete(session);
      throw error;
    }
    if (this.watching.get(session) !== attempt) { if (ownsSocket) client.close(); return; }
    this.subscriptions.set(session, client);
    this.ctx.waitUntil(client.subscribe("/chat/subscribe", {
      session_id: session, capabilities: ["chat_cancel", "delta_stream"],
    }, (event) => {
      const record = object(event), payload = object(record.payload);
      if (payload.session_id !== session || this.subscriptions.get(session) !== client) return;
      const captured = transport === "gadget" && this.native.captureGadgetEvent(session, owner, record);
      // 唤醒已完成的回复及独立返回的媒体。
      if (captured || ["delta.message_done", "delta.presentation", "sessions.updated", "message.assistant"].includes(string(record.event))) {
        const diagnostic = this.store.get<Diagnostic>("diagnostic");
        if (diagnostic?.session === session) this.store.set("diagnostic", { ...diagnostic, event_received: true });
        this.dirtySessions.add(session);
        this.eventRevision++;
        this.ctx.waitUntil(this.pump(false));
      }
    }, ownsSocket ? 120_000 : 0).catch(() => {}).finally(() => {
      if (this.subscriptions.get(session) === client) this.subscriptions.delete(session);
      if (this.watching.get(session) === attempt) this.watching.delete(session);
      if (ownsSocket) client.close();
    }));
  }

  private pump(fullScan = false): Promise<void> {
    if (fullScan) this.pendingFullScan = true;
    if (this.pumping) {
      this.eventRevision++;
      return this.pumping;
    }
    this.pumping = this.run().catch((error) => {
      this.store.set("last_pump_error", { code: failureCode(error), at: Date.now() });
      this.ctx.waitUntil(this.wakeWithin(5000));
    }).finally(() => { this.pumping = undefined; });
    return this.pumping;
  }

  private async run() {
    let revision;
    let loops = 0;
    do {
      revision = this.eventRevision;
      const fullScan = this.pendingFullScan;
      this.pendingFullScan = false;
      const dirty = new Set(this.dirtySessions);
      this.dirtySessions.clear();
      await this.deliver();
      await this.diagnostic().catch((error) => {
        this.store.set("diagnostic-error", { code: failureCode(error), at: Date.now() });
      });
      await this.native.recoverLegacy();
      // These are unsent transport receipts. Forward the burst immediately;
      // an earlier Muse turn never gates the next input.
      for (let sent = 0; sent < 20; sent++) {
        const task = this.store.candidate();
        if (!task) break;
        try {
          if (APPROVAL_COMMAND.test(task.text.trim())) await this.handleApprovalCommand(task);
          else await this.native.forward(task);
          this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key=?", "task-error:" + task.id);
        }
        catch (error) {
          if (error instanceof MuseOwnerUnavailable && error.message === "no_enabled_accounts_for_channel") {
            this.ctx.storage.transactionSync(() =>
              this.store.complete(task, "当前渠道没有可调度的 Muse 账号，这条消息未提交。请在管理台分配账号后再发送。", "failed"));
            continue;
          }
          if (error instanceof MuseOwnerUnavailable && error.account && ["muse_account_auth_expired", "muse_gadget_retryable"].includes(error.message)) {
            const temporary = error.message === "muse_gadget_retryable";
            this.ctx.storage.transactionSync(() => this.store.waitForFailover(task, error.account!, temporary));
            if (!temporary) continue;
          }
          const at = Date.now();
          this.store.set("task-error:" + task.id, { code: failureCode(error), at, retry_after: at + 15000 });
        }
      }
      const uncertainSessions = new Set(
        this.ctx.storage.sql.exec<{ session: string }>(
          "SELECT DISTINCT session FROM tasks WHERE state='unknown' AND session IS NOT NULL").toArray().map((row) => row.session),
      );
      const now = Date.now();
      const targets = new Map<string, NativeSession>();
      for (const id of new Set([...dirty, ...uncertainSessions])) {
        const binding = this.native.session(id);
        if (binding) targets.set(id, binding);
      }
      if (fullScan) {
        for (const binding of this.native.dueSessions(now)) targets.set(binding.session, binding);
      }
      for (const binding of targets.values()) {
        try {
          const produced = await this.native.collect(binding);
          this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key=?", "native-error:" + binding.session);
          if (produced) await this.deliver();
          if (produced || (this.native.turns.newWork(binding.session) || this.native.turns.lastRunnerWasWorking(binding.session)) && this.native.runnerCheckDue(binding.session, now, binding.gadget_history_denied ? 60_000 : 15_000)
              || binding.history_retry_at > 0 && (!binding.gadget_history_denied || binding.history_retry_at <= now)) {
            // A terminal snapshot authorizes a fresh drain, not a guessed reply.
            this.ctx.waitUntil(this.native.refreshActivity(binding).then((terminal) => {
              if (terminal) {
                this.dirtySessions.add(binding.session);
                this.eventRevision++;
                return this.pump(false);
              }
            }).catch(() => {}));
          }
        } catch (error) {
          this.store.set("native-error:" + binding.session, { code: failureCode(error), at: Date.now() });
          // A stale history failure must not prevent a pinned Muse status check.
          // Pending outputs and the history cursor remain intact either way.
          const deferred = this.native.deferStaleHistory(binding);
          if (deferred) {
            this.ctx.waitUntil(this.native.refreshActivity(binding, isMissingMuseSession(error)).catch(() => {}));
          }
        }
      }
      if (!this.slot && fullScan && Date.now() - this.lastOutboxSync >= 10_000) {
        this.lastOutboxSync = Date.now();
        try {
          const pulled = await this.outbox.sync({ weixin: this.config("weixin"), wecom: this.config("wecom") });
          if (pulled > 0) await this.deliver();
        } catch { /* VM outbox 增量同步独立于实时对话，单次失败不阻塞主流程 */ }
      }
      if (this.pendingDelivery()) await this.deliver();
      loops++;
    } while (loops < 10 && (revision !== this.eventRevision || this.dirtySessions.size > 0 || this.pendingFullScan || this.store.candidate()));
    if (this.active() || this.pendingDelivery()) await this.wakeWithin(15_000);
  }

  private async diagnostic() {
    const diagnostic = this.store.get<Diagnostic>("diagnostic");
    if (!diagnostic || diagnostic.state === "succeeded" || diagnostic.state === "failed") return;
    if (diagnostic.state === "preparing") {
      await this.rpc(async (rpc, owner) => {
        const started = object(await rpc.call("/session/start", 0, "POST", {
          method: "/api/session/start", params: { origin: "fresh", lifecycle: "persistent", title: "CF managed isolated verification" },
        }));
        const session = string(started.session_id);
        if (!session) throw new Error("session_unavailable");
        this.store.set("diagnostic", { ...diagnostic, owner, session, state: "submission_unknown", submitted_at: Date.now() });
        this.ctx.waitUntil(this.watch(session, owner).catch(() => {}));
        await rpc.open("/chat/stream", 0, "POST", {
          session_id: session, node_id: "cf-managed-diagnostic", capabilities: {},
          items: [{ type: "text", text: "只回复：CF 托管独立验证成功。不要执行其他操作。" }],
        });
      });
      return;
    }
    if (!diagnostic.session) return;
    const session = diagnostic.session;
    const owner = diagnostic.owner ?? await this.native.resolveOwner(session);
    if (!diagnostic.owner) this.store.set("diagnostic", { ...diagnostic, owner });
    this.ctx.waitUntil(this.watch(session, owner).catch(() => {}));
    const history = object(await this.rpc((rpc) => rpc.call("/chat/history?session_id=" + encodeURIComponent(session) + "&limit=40", 0), owner));
    if (this.history(history).some((event) => event.event_name === "message.assistant"
      && object(event.payload).status === "completed" && string(object(event.payload).display_text))) {
      this.store.set("diagnostic", { ...this.store.get<Diagnostic>("diagnostic")!, state: "succeeded", completed_at: Date.now() });
    }
  }

  private history(response: Record<string, unknown>) {
    if (!Array.isArray(response.chat_events)) throw new Error("history_unavailable");
    return response.chat_events.map(object).filter((event) => Number.isSafeInteger(event.seq));
  }

  private async sendTextBubble(route: Incoming, config: ChannelConfig, reqId: string, text: string) {
    if (route.channel === "weixin") {
      await weixinCall("sendmessage", config, {
        msg: { from_user_id: "", to_user_id: route.chat, client_id: reqId,
          message_type: 2, message_state: 2, context_token: route.context,
          item_list: [{ type: 1, text_item: { text } }] },
        base_info: { channel_version: "2.4.9", bot_agent: "Muse/1.0" },
      });
    } else {
      assertPlatformSuccess(await this.frame({ cmd: "aibot_send_msg", headers: { req_id: reqId },
        body: { chatid: route.chat, chat_type: route.group ? 2 : 1, msgtype: "markdown", markdown: { content: text } } }));
    }
  }

  /** 当微信主动推送收到腾讯明确业务拒收（如 context_token 失效）时，安全回退到已启用的企微渠道。 */
  private queueWecomFallback(row: Outbound, files: string[]): boolean {
    const wecom = this.config("wecom");
    const route = JSON.parse(row.route) as Incoming;
    if (!wecom || route.channel !== "weixin" || route.group) return false;
    const task = this.store.task(row.task_id);
    if (!task.message_id.startsWith("push:") && !task.message_id.startsWith("outbox:")) return false;
    const origin: FallbackOrigin = { account: route.account, chat: route.chat };
    const target = wecomFallbackTarget(this.config("weixin"), wecom, origin);
    if (!target) return false;
    const fallbackId = "fallback:" + task.message_id;
    const recent = this.native.latestRoute("wecom", wecom.account, target, false);
    const fallbackRoute: Incoming = {
      id: fallbackId,
      channel: "wecom",
      account: wecom.account,
      chat: recent?.chat ?? target,
      sender: recent?.sender ?? target,
      group: false,
      text: row.text || "[附件]",
      context: "",
    };
    let created = false;
    this.ctx.storage.transactionSync(() => {
      const next = this.store.ingest(fallbackRoute);
      if (next) {
        this.store.complete(next, row.text);
        this.store.set("wecom-fallback-origin:" + next.id, origin);
        if (files.length) {
          const owner = this.store.get<MuseOwner>("outbound-owner:" + row.task_id);
          if (owner) this.store.setOutboundFiles(next.id, files, owner);
          else this.store.set("outbound-files:" + next.id, files);
        }
        this.store.set("outbound-fallback:" + row.id, { at: Date.now(), fallback_task_id: next.id });
        created = true;
      }
    });
    return created;
  }

  private async sendWecomMedia(route: Incoming, reqId: string, media: { msgType: string; mediaId: string }) {
    assertPlatformSuccess(await this.frame({
      cmd: "aibot_send_msg",
      headers: { req_id: reqId },
      body: { chatid: route.chat, chat_type: route.group ? 2 : 1,
        msgtype: media.msgType, [media.msgType]: { media_id: media.mediaId } },
    }));
  }

  private async deliver() {
    // A push request can arrive while an alarm is uploading a pending attachment.
    const run = () => this.deliverPending();
    const pass = this.delivering ? this.delivering.then(run, run) : run();
    this.delivering = pass;
    try { await pass; }
    finally { if (this.delivering === pass) this.delivering = undefined; }
  }

  private async deliverPending() {
    if (!this.ctx.storage.sql.exec("SELECT 1 FROM outbound WHERE state='pending' LIMIT 1").toArray().length) return;
    let fallbackCreated = false;
    // Reserve half the batch for each enabled transport. A broken socket backs off as a unit.
    const channels = (["weixin", "wecom"] as const).filter((channel) =>
      this.config(channel)?.enabled && (channel !== "wecom" || !this.wecomDeferred()));
    const rows = channels.flatMap((channel) => this.ctx.storage.sql.exec<Outbound>(`SELECT o.* FROM outbound o
      LEFT JOIN metadata m ON m.key='outbound-error:' || o.id
      WHERE o.state='pending' AND json_extract(o.route,'$.channel')=? AND json_extract(o.route,'$.account')=?
        AND COALESCE(json_extract(m.value,'$.retry_after'),0)<=? ORDER BY o.id LIMIT ?`,
      channel, this.config(channel)!.account, Date.now(), 10 / channels.length).toArray());
    for (const row of rows) {
      const route = JSON.parse(row.route) as Incoming;
      const config = this.config(route.channel);
      if (!config?.enabled || config.account !== route.account) continue;
      const task = this.store.task(row.task_id);
      const fallback = route.channel === "wecom" && /^(?:fallback:(?:push|outbox):|outbox:wx-fallback:)/.test(task.message_id);
      const deliveryAllowed = () => {
        const current = this.config(route.channel);
        if (!current?.enabled || current.account !== route.account) return false;
        const recipientAllowed = route.group
          ? route.channel === "wecom" && current.allowedSenders.includes(route.sender)
            && this.native.latestRoute("wecom", route.account, route.chat, true, [route.sender]) !== null
          : current.allowedSenders.includes(route.chat);
        const origin = fallback && this.store.get<FallbackOrigin>("wecom-fallback-origin:" + task.id);
        if (recipientAllowed && (!fallback || (origin && !route.group
            && wecomFallbackTarget(this.config("weixin"), current, origin) === route.chat))) return true;
        const code = fallback ? "fallback_recipient_unverified" : "recipient_not_allowed";
        this.ctx.storage.transactionSync(() => {
          this.store.set("outbound-error:" + row.id, { code, at: Date.now() });
          this.ctx.storage.sql.exec("UPDATE outbound SET state='cancelled' WHERE id=?", row.id);
        });
        return false;
      };
      if (!deliveryAllowed()) continue;
      const files = this.store.get<string[]>("outbound-files:" + row.task_id) ?? [];
      // Each chunk has its own persisted send boundary. Ambiguous chunks are never replayed.
      const parts = this.store.get<number>("outbound-part:" + row.id) ?? 0;
      const chunks = row.text ? (row.text.match(/[\s\S]{1,900}/gu) ?? [""]) : (files.length ? [] : [""]);
      const filePart = this.store.get<number>("outbound-file-part:" + row.id) ?? 0;
      const identity = this.store.get<string>("outbound-id:" + row.id) ?? crypto.randomUUID();
      this.store.set("outbound-id:" + row.id, identity);

      let failed = false;
      for (let i = parts; i < chunks.length; i++) {
        if (route.channel === "wecom" && !await this.prepareWecomDelivery(config)) { failed = true; break; }
        if (!deliveryAllowed()) { failed = true; break; }
        this.ctx.storage.sql.exec("UPDATE outbound SET state='sending' WHERE id=?", row.id);
        try {
          await this.sendTextBubble(route, config, "cf-" + identity + "-" + i, chunks[i]);
          const allDone = i + 1 === chunks.length && filePart >= files.length;
          this.ctx.storage.transactionSync(() => {
            this.store.set("outbound-part:" + row.id, i + 1);
            this.ctx.storage.sql.exec("UPDATE outbound SET state=? WHERE id=?", allDone ? "delivered" : "pending", row.id);
          });
        } catch (error) {
          const code = failureCode(error);
          this.store.set("outbound-error:" + row.id, { code, at: Date.now() });
          this.ctx.storage.sql.exec("UPDATE outbound SET state='unknown' WHERE id=?", row.id);
          // 仅在首片被腾讯明确业务拒收（确定未送达）时触发企微兜底，绝不对超时不确定的发送重放。
          if (route.channel === "weixin" && i === 0 && error instanceof PlatformRejection) {
            if (this.queueWecomFallback(row, files)) fallbackCreated = true;
          }
          failed = true;
          break;
        }
      }
      if (failed) continue;

      attachments: for (let f = filePart; f < files.length; f++) {
        if (route.channel === "wecom" && !await this.prepareWecomDelivery(config)) break;
        const sandboxPath = files[f];
        let payload: { bytes: Uint8Array; fileName: string };
        try {
          let owner = this.store.get<MuseOwner>("outbound-owner:" + row.task_id);
          if (!owner) {
            const session = this.store.task(row.task_id).session;
            if (!session) throw new MuseOwnerUnavailable("muse_owner_unresolved");
            owner = await this.native.resolveOwner(session);
            this.store.set("outbound-owner:" + row.task_id, owner);
          }
          payload = await this.rpc((client) => readSandboxFile((op) => op(client), sandboxPath), owner);
        } catch (error) {
          if (!(error instanceof Error) || !/^(media_too_large|outbound_file_(not_allowed|not_found|empty)|rpc_http_404)$/.test(error.message)) {
            const at = Date.now();
            this.store.set("outbound-error:" + row.id, { code: failureCode(error), at, retry_after: at + 15000 });
            break;
          }
          const reason = error instanceof Error && error.message === "media_too_large"
            ? `附件 ${sandboxPath.split("/").pop()} 超过 CF 托管 6MB 单文件上限，已保留在沙箱：/home/hatch/${sandboxPath}`
            : `附件 ${sandboxPath.split("/").pop()} 暂时无法读取（/home/hatch/${sandboxPath}）`;
          if (!deliveryAllowed()) break attachments;
          this.ctx.storage.sql.exec("UPDATE outbound SET state='sending' WHERE id=?", row.id);
          try {
            await this.sendTextBubble(route, config, "cf-" + identity + "-fn-" + f, reason);
            this.ctx.storage.transactionSync(() => {
              this.store.set("outbound-file-part:" + row.id, f + 1);
              this.ctx.storage.sql.exec("UPDATE outbound SET state=? WHERE id=?", f + 1 === files.length ? "delivered" : "pending", row.id);
            });
          } catch (sendErr) {
            this.store.set("outbound-error:" + row.id, { code: failureCode(sendErr), at: Date.now() });
            this.ctx.storage.sql.exec("UPDATE outbound SET state='unknown' WHERE id=?", row.id);
            break;
          }
          continue;
        }

        const reqId = "cf-" + identity + "-f" + f;
        const fileFallbackKey = "outbound-file-fallback:" + row.id + ":" + f;
        let sendAsFile = this.store.get<boolean>(fileFallbackKey) === true;
        for (;;) {
          let wxItem: Record<string, unknown> | undefined;
          let wcMedia: Awaited<ReturnType<typeof uploadWecomMedia>> | undefined;
          try {
            if (route.channel === "weixin") {
              wxItem = await uploadWeixinMedia(config, route.chat, payload.bytes, payload.fileName);
            } else {
              wcMedia = await uploadWecomMedia((frame) => this.frame(frame), payload.bytes, payload.fileName, sendAsFile ? "file" : undefined);
            }
          } catch (error) {
            const at = Date.now();
            const code = failureCode(error);
            // Upload frames cannot create a chat message, even when their response is lost.
            if (sendAsFile || (route.channel === "wecom" && WECOM_UPLOAD_TRANSPORT_ERRORS.has(code))) {
              this.store.set("outbound-error:" + row.id, { code, at, retry_after: at + 15000 });
            } else {
              this.store.set("outbound-error:" + row.id, { code, at });
              this.ctx.storage.sql.exec("UPDATE outbound SET state='unknown' WHERE id=?", row.id);
            }
            break attachments;
          }

          if (!deliveryAllowed()) break attachments;
          this.ctx.storage.sql.exec("UPDATE outbound SET state='sending' WHERE id=?", row.id);
          try {
            if (route.channel === "weixin") {
              await weixinCall("sendmessage", config, {
                msg: { from_user_id: "", to_user_id: route.chat, client_id: reqId,
                  message_type: 2, message_state: 2, context_token: route.context,
                  item_list: [wxItem!] },
                base_info: { channel_version: "2.4.9", bot_agent: "Muse/1.0" },
              });
            } else {
              await this.sendWecomMedia(route, sendAsFile ? reqId + "-file" : reqId, wcMedia!);
            }
          } catch (error) {
            const code = failureCode(error);
            if (wcMedia && wcMedia.msgType !== "file" && code === "platform_rejected_846697") {
              // The native send was rejected. Persist fallback intent before any new upload.
              this.ctx.storage.transactionSync(() => {
                this.store.set(fileFallbackKey, true);
                this.ctx.storage.sql.exec("UPDATE outbound SET state='pending' WHERE id=?", row.id);
              });
              sendAsFile = true;
              continue;
            }
            this.store.set("outbound-error:" + row.id, { code, at: Date.now() });
            this.ctx.storage.sql.exec("UPDATE outbound SET state='unknown' WHERE id=?", row.id);
            if (route.channel === "weixin" && f === 0 && chunks.length === 0 && error instanceof PlatformRejection) {
              if (this.queueWecomFallback(row, files)) fallbackCreated = true;
            }
            break attachments;
          }

          this.ctx.storage.transactionSync(() => {
            this.store.set("outbound-file-part:" + row.id, f + 1);
            const receiptKey = "outbound-media-sent:" + row.id;
            this.store.set(receiptKey, (this.store.get<number>(receiptKey) ?? 0) + 1);
            if (sendAsFile) {
              const fallbackKey = "outbound-media-fallback:" + row.id;
              this.store.set(fallbackKey, (this.store.get<number>(fallbackKey) ?? 0) + 1);
              this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key=?", fileFallbackKey);
            }
            this.ctx.storage.sql.exec("DELETE FROM metadata WHERE key=?", "outbound-error:" + row.id);
            this.ctx.storage.sql.exec("UPDATE outbound SET state=? WHERE id=?", f + 1 === files.length ? "delivered" : "pending", row.id);
          });
          break;
        }
      }
    }
    if (fallbackCreated) await this.deliverPending();
  }
}
