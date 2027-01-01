import { MUSE_WEB_COOKIE_ONLY } from "./muse-web-native";
import { initializeApprovalTotals } from "./approval-totals";
import { DurableObject } from "cloudflare:workers";
import { readGadgetInput, verifyGadget } from "./gadget";
import { GadgetStore } from "./gadget-store";
import { AdminInputError, readCookieInput } from "./admin-input";
import { ADMIN_SESSION_SECONDS } from "./admin-session";
import { APPROVAL_MODE_PATH, APPROVAL_AFTER_HEADER, APPROVAL_EVENTS_HEADER, APPROVAL_LIMIT_HEADER, MANUAL_APPROVAL_ALLOW, MANUAL_APPROVAL_LIST, submitApproval, parsePolicy,
  pendingApproval, pendingApprovalRows, pollApprovals, unwrapRecord, validApprovalId,
  type ApprovalMode, type ApprovalDecisionState, type DecisionAudit, type HeldApproval } from "./approval-policy";
import { inspectChannels, publishedChannelStates, unknownChannels, type ChannelHealthReport } from "./channel-health";
import { authorized, json } from "./http";
import { APPROVAL_GADGET_SOCKET, MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_COOKIE_EXPIRED_HEADER,
  MUSE_EXCLUDED_ACCOUNTS_HEADER, MUSE_GADGET_HEADER, MUSE_MANAGED_CHANNEL_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "./managed/muse-owner";
import type { Channel } from "./managed/protocol";
import { CookieController, type CredentialState, type CredentialStore } from "./muse";
import { MuseRpc } from "./noise";
import { OPENCHAT_MEDIA_CONTENT, OPENCHAT_ORIGIN_HEADER, OpenChatVideos, verifyVideoAccess, videoAccessToken, videoUnavailable } from "./openchat-media-links";
import { OPENCHAT_KEY_PATH, OPENCHAT_KEY_REVEAL_PATH, OpenChatKeyStore } from "./openchat-keys";
import { chatError, chatKey, ChatQueue, IOS_CHAT_PATH, runMuseChat, serveChat, type MuseOutputOptions } from "./openai-chat";

const MAX_ACCOUNTS = 20;
const COOLDOWN_MS = 60_000;
const APPROVAL_RECONCILE_MS = 300_000;
const ACCOUNT_GENERATION = "X-Muse-Internal-Generation";
const ACCOUNT_LOOKUP_TIMEOUT_MS = 3_000;
const ALERT_RETRY_MS = 60_000;

type ApprovalCheckpoint = { generation: number; checked: number; accepted: number; unavailable: boolean };

type IsolatedAccount = { isolated: boolean; account?: string; generation?: number; deleted?: boolean };

export type PoolStrategy = "failover" | "round_robin" | "lru";

const MANAGED_CHANNELS: readonly Channel[] = ["weixin", "wecom"];
function isManagedChannel(value: unknown): value is Channel {
  return value === "weixin" || value === "wecom";
}
function parseManagedChannels(value: unknown): Channel[] | null {
  if (!Array.isArray(value) || value.length > MANAGED_CHANNELS.length || !value.every(isManagedChannel)
      || new Set(value).size !== value.length) return null;
  return MANAGED_CHANNELS.filter((channel) => value.includes(channel));
}
/** Existing accounts keep both channels; an explicit empty list opts out only of new managed sessions. */
function readManagedChannels(value: string | null): readonly Channel[] {
  if (value === null) return MANAGED_CHANNELS;
  try { return parseManagedChannels(JSON.parse(value)) ?? []; }
  catch { return []; }
}

type AccountRow = {
  id: string;
  label: string;
  is_default: number;
  enabled: number;
  last_used_at: number;
  cooldown_until: number;
  success_count: number;
  fail_count: number;
  created_at: number;
  managed_channels: string | null;
  generation: number;
  deleting: number;
};

/** One coordinator owns the multi-account registry and each named DO owns its personal rotating Cookie. */
export class MuseCredentials extends DurableObject<Env> {
  private readonly controller: CookieController;
  private readonly gadgets: GadgetStore;
  private channelProbe?: Promise<ChannelHealthReport>;
  private schemaReady = false;
  private rrCursor = 0;
  private nextApprovalCheck = 0;
  private schedulingApproval?: Promise<void>;
  // At most one token per active account. A disconnect invalidates any scan still waiting on RPC.
  private readonly approvalScans = new Map<string, symbol>();
  private readonly creating = new Map<string, number>();
  private readonly isolatedRequests = new Set<Promise<Response>>();
  private resetting = false;
  private readonly iosChats = new ChatQueue();
  private openChatKeyStore?: OpenChatKeyStore;
  private openChatVideoStore?: OpenChatVideos;

  private get openChatVideos() {
    return this.openChatVideoStore ??= new OpenChatVideos(this.ctx.storage);
  }

  private get openChatKeys() {
    return this.openChatKeyStore ??= new OpenChatKeyStore(this.ctx.storage);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS credential_state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS approval_decisions (id TEXT PRIMARY KEY, state TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS permanent_approvals (id TEXT PRIMARY KEY)");
    initializeApprovalTotals(ctx.storage);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS approval_notifications (id TEXT PRIMARY KEY, notified_at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS alert_retries (id TEXT PRIMARY KEY, text TEXT NOT NULL, due INTEGER NOT NULL, expires INTEGER)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS service_events (kind TEXT PRIMARY KEY, value TEXT NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS admin_sessions (hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS muse_accounts (id TEXT PRIMARY KEY, label TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, last_used_at INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0, success_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, managed_channels TEXT)");
    this.gadgets = new GadgetStore(ctx.storage.sql);
    const store: CredentialStore = {
      load: () => {
        const row = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM credential_state WHERE id=1").toArray()[0];
        return row ? JSON.parse(row.value) as CredentialState : undefined;
      },
      save: (state) => {
        ctx.storage.sql.exec("INSERT INTO credential_state VALUES (1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value", JSON.stringify(state));
      },
    };
    this.controller = new CookieController(env, store, () => Boolean(this.event<{ isolated?: boolean }>("isolated_account")?.isolated));
  }

  private ensureAccountSchema() {
    if (this.schemaReady) return;
    const cols = new Set(
      this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(muse_accounts)").toArray().map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ["enabled", "INTEGER NOT NULL DEFAULT 1"],
      ["last_used_at", "INTEGER NOT NULL DEFAULT 0"],
      ["cooldown_until", "INTEGER NOT NULL DEFAULT 0"],
      ["success_count", "INTEGER NOT NULL DEFAULT 0"],
      ["fail_count", "INTEGER NOT NULL DEFAULT 0"],
      ["managed_channels", "TEXT"],
      ["generation", "INTEGER NOT NULL DEFAULT 0"],
      ["deleting", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, ddl] of additions) {
      if (!cols.has(col)) {
        this.ctx.storage.sql.exec(`ALTER TABLE muse_accounts ADD COLUMN ${col} ${ddl}`);
      }
    }
    this.schemaReady = true;
  }

  startAdminSession(hash: string) {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM admin_sessions WHERE expires_at <= ?", now);
    this.ctx.storage.sql.exec("INSERT INTO admin_sessions VALUES (?,?)", hash, now + ADMIN_SESSION_SECONDS * 1000);
  }

  hasAdminSession(hash: string) {
    const session = this.ctx.storage.sql.exec("SELECT 1 FROM admin_sessions WHERE hash=? AND expires_at>?", hash, Date.now());
    return session.toArray().length > 0;
  }

  endAdminSession(hash: string) {
    this.ctx.storage.sql.exec("DELETE FROM admin_sessions WHERE hash=?", hash);
  }

  private isIsolated(): boolean {
    return Boolean(this.event<{ isolated?: boolean }>("isolated_account")?.isolated);
  }

  /** Drain request bodies, rotations and audit writes before replacing the account generation. */
  private async isolatedRequest(request: Request, path: string): Promise<Response> {
    const account = request.headers.get("X-Muse-Internal-Account") ?? undefined;
    const generation = Number(request.headers.get(ACCOUNT_GENERATION) ?? 0);
    const saved = this.event<IsolatedAccount>("isolated_account");
    const current = saved?.generation ?? 0;
    const initialize = path === "/admin/internal-init" && request.method === "POST";
    const wipe = path === "/admin/internal-wipe" && request.method === "POST";
    if (this.resetting || !Number.isSafeInteger(generation) || generation < current
        || (generation > current && !initialize) || (saved?.deleted && generation === current && !wipe)) {
      return json({ error: "account_generation_conflict" }, 409);
    }
    if (wipe || (initialize && generation > current)) {
      this.resetting = true;
      try {
        await Promise.allSettled(this.isolatedRequests);
        await this.controller.resetAccount(() => this.ctx.storage.transactionSync(() => {
          for (const table of ["credential_state", "approval_decisions", "permanent_approvals", "approval_notifications", "alert_retries", "service_events"]) {
            this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
          }
          this.record("isolated_account", { isolated: true, account, generation, deleted: wipe });
        }));
        return json({ ok: true, generation });
      } finally {
        this.resetting = false;
      }
    }
    if (!saved?.isolated || (account && !saved.account)) this.record("isolated_account", { isolated: true, account, generation });
    if (initialize) return json({ ok: true, generation });
    const operation = this.handleIsolated(request, path);
    this.isolatedRequests.add(operation);
    try { return await operation; }
    finally { this.isolatedRequests.delete(operation); }
  }

  private async handleIsolated(request: Request, path: string): Promise<Response> {
    if (path === "/admin/internal-scheduled-renew" && request.method === "POST") {
      const body = await request.json<{ scheduledTime?: number; cron?: string; accountLabel?: string }>().catch(
        (): { scheduledTime?: number; cron?: string; accountLabel?: string } => ({}),
      );
      return json(await this.scheduledRenewal(body.scheduledTime ?? Date.now(), body.cron ?? "54 20 * * *", body.accountLabel));
    }
    if (path === "/admin/internal-poll-approvals" && request.method === "POST") {
      const body = await request.json<{ source?: string; accountLabel?: string; accountId?: string }>().catch(
        (): { source?: string; accountLabel?: string; accountId?: string } => ({}),
      );
      const result = await this.pollLocal(body.source ?? "durable_object_alarm", body.accountLabel, body.accountId);
      const state = !result.ok ? await this.controller.publicCookieState().catch(() => "unverified") : undefined;
      const retryAlert = !result.ok && this.hasAlertRetries();
      return json({ ...result, unavailable: !retryAlert && (state === "needs_login" || state === "unconfigured") });
    }
    return this.handleAccountLocal(request, path);
  }

  private ensurePrimaryAccountRow() {
    this.ensureAccountSchema();
    const existing = this.ctx.storage.sql.exec<AccountRow>("SELECT * FROM muse_accounts WHERE id=?", PRIMARY_ACCOUNT_ID).toArray()[0];
    if (!existing) {
      const hasDefault = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM muse_accounts WHERE is_default=1 LIMIT 1").toArray().length > 0;
      this.ctx.storage.sql.exec(
        "INSERT INTO muse_accounts (id, label, is_default, enabled, last_used_at, cooldown_until, success_count, fail_count, created_at) VALUES (?,?,?,1,0,0,0,0,?)",
        PRIMARY_ACCOUNT_ID,
        "主账号",
        hasDefault ? 0 : 1,
        Date.now(),
      );
      return;
    }
    const hasDefault = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM muse_accounts WHERE is_default=1 LIMIT 1").toArray().length > 0;
    if (!hasDefault) {
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET is_default=1 WHERE id=?", PRIMARY_ACCOUNT_ID);
    }
  }

  private defaultAccountId(): string {
    this.ensureAccountSchema();
    const row = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM muse_accounts WHERE is_default=1 LIMIT 1").toArray()[0];
    return row?.id || PRIMARY_ACCOUNT_ID;
  }

  private poolStrategy(): PoolStrategy {
    const saved = this.event<{ strategy?: string }>("pool_config")?.strategy;
    if (saved === "round_robin" || saved === "lru" || saved === "failover") return saved;
    return "failover";
  }

  private hasAccount(id: string): boolean {
    if (id === PRIMARY_ACCOUNT_ID) return true;
    this.ensureAccountSchema();
    return this.ctx.storage.sql.exec("SELECT 1 FROM muse_accounts WHERE id=? AND deleting=0", id).toArray().length > 0;
  }

  private activeGeneration(id: string) {
    return this.ctx.storage.sql.exec<{ generation: number }>(
      "SELECT generation FROM muse_accounts WHERE id=? AND deleting=0", id,
    ).toArray()[0]?.generation;
  }

  private forwardToAccount(accountId: string, request: Request, generation?: number): Promise<Response> {
    this.ensureAccountSchema();
    generation ??= this.activeGeneration(accountId);
    if (generation === undefined) return Promise.resolve(json({ error: "account_not_found" }, 404));
    const headers = new Headers(request.headers);
    headers.set(ACCOUNT_GENERATION, String(generation));
    headers.set("X-Muse-Internal-Isolated", "1");
    headers.set("X-Muse-Internal-Account", accountId);
    headers.delete("X-Muse-Account");
    const url = new URL(request.url);
    url.protocol = "https:";
    url.host = "internal";
    url.port = "";
    return this.env.CREDENTIALS.getByName(accountId).fetch(new Request(url, new Request(request, { headers })));
  }

  private async handleAccountLocal(request: Request, path: string): Promise<Response> {
    if (path === "/channel-health" && request.method === "GET") {
      return json(publishedChannelStates(this.channelSnapshot()?.data ?? unknownChannels()));
    }
    if (path === "/cookie-health" && request.method === "GET") {
      return json({ state: await this.controller.publicCookieState() });
    }
    if (path === "/admin/current-cookie" && request.method === "POST") return this.controller.showCurrentCookie();
    await this.ensureAlarm();
    if (request.method === "GET" && path === MANUAL_APPROVAL_LIST) return this.manualPendingApprovals(request);
    const approval = MANUAL_APPROVAL_ALLOW.exec(path);
    if (request.method === "POST" && approval) return this.manuallyApprove(approval[1], approval[2] === "allow-always" ? "allow_always" : "allow_once");
    if (path === "/admin/channels" && request.method === "GET") return json(await this.channels());
    if (path === "/admin/cookie") {
      if (request.method === "GET") return this.dashboard(await this.controller.adminStatus());
      if (request.method !== "POST") return json({ error: "not_found" }, 404);
      try {
        const result = await this.controller.replaceCookies(await readCookieInput(request));
        if (result.ok) {
          if (!this.isIsolated()) await this.resumeApprovalPolling(PRIMARY_ACCOUNT_ID);
          await this.notifyManagedReconnect();
        }
        return await this.dashboard(result);
      }
      catch (error) {
        if (error instanceof AdminInputError) return json({ error: error.code }, error.status);
        throw error;
      }
    }
    if (path === "/admin/renew" && request.method === "POST") {
      await this.scheduledRenewal(Date.now(), "manual_admin");
      return this.dashboard(await this.controller.adminStatus());
    }
    if (path === "/admin/approvals/poll" && request.method === "POST") {
      const explicitAccount = request.headers.get("X-Muse-Account")?.trim();
      const pollResult = explicitAccount ? await this.pollLocal("manual_admin") : await this.poll("manual_admin");
      const dash = await (await this.dashboard(await this.controller.adminStatus())).json<Record<string, unknown>>();
      return json({ ...dash, poll_result: pollResult });
    }
    if (path === "/admin/probe-rpc" && request.method === "POST") {
      const started = Date.now();
      try {
        await this.controller.useRpc((rpc) => rpc.call("/api/session/list", 0));
        return json({ ok: true, stage: "worker_owned_noise_rpc", latency_ms: Date.now() - started });
      } catch {
        const session = await this.controller.probeSessionAfterFailure().catch(() => undefined);
        return json({ ok: false, error: "worker_rpc_failed", latency_ms: Date.now() - started, ...session }, 502);
      }
    }
    if (path === "/approvals/status" || path === "/renewal/scheduled-status") return json(await this.serviceStatus(path));
    if (path === "/approvals/poll") {
      const explicitAccount = request.headers.get("X-Muse-Account")?.trim();
      return json(explicitAccount ? await this.pollLocal("manual") : await this.poll());
    }
    if (path === "/probe/worker-rpc") {
      try { await this.controller.useRpc((rpc) => rpc.call("/api/session/list", 0)); return json({ ok: true, stage: "worker_owned_noise_rpc" }); }
      catch { return json({ ok: false, error: "worker_rpc_failed" }, 502); }
    }
    return this.controller.fetch(request);
  }

  private async dispatchAccount(accountId: string,
                                request: Request,
                                path: string,
                                knownVm?: string): Promise<Response> {
    if (path === MANAGED_MUSE_SOCKET && request.headers.get(MUSE_GADGET_HEADER) === "1") {
      return this.gadgetSocket(accountId, request.headers.get(MUSE_VM_HEADER) || undefined);
    }
    const cookie = accountId === PRIMARY_ACCOUNT_ID ? this.handleAccountLocal(request, path) : this.forwardToAccount(accountId, request);
    if (path !== MANAGED_MUSE_SOCKET) return cookie;
    const response = await cookie.catch(() => json({ error: "managed_cookie_unavailable" }, 502));
    const requestedVm = request.headers.get(MUSE_VM_HEADER);
    if (response.status === 101 && response.webSocket && (!requestedVm || response.headers.get(MUSE_VM_HEADER) === requestedVm)) {
      return response;
    }
    if (request.headers.get(MUSE_WEB_COOKIE_ONLY) === "1" || !this.gadgets.status(accountId).configured) return response;

    // A fallback connection must never substitute the VM of an existing session.
    const configuredVm = accountId === PRIMARY_ACCOUNT_ID ? this.env.MUSE_VM_ID : undefined;
    const vm = requestedVm || configuredVm || knownVm || (await this.accountStatusSnapshot(accountId).catch(() => null))?.vm_id;
    const gadget = await this.gadgetSocket(accountId, typeof vm === "string" ? vm : undefined);
    if (gadget.webSocket && response.webSocket) {
      response.webSocket.accept();
      response.webSocket.close(1000, "Pinned VM mismatch");
    }
    const failure = response.status === 502 || response.status === 503
      ? await response.clone().json<{ error?: string; stage?: string; upstream_status?: number }>().catch(() => null) : null;
    const expired = failure?.error === "cookie_requires_login"
      || (failure?.stage === "/api/auth/check" && failure.upstream_status === 401);
    if (gadget.webSocket) {
      await response.body?.cancel().catch(() => {});
      if (expired) gadget.headers.set(MUSE_COOKIE_EXPIRED_HEADER, "1");
      return gadget;
    }
    if (expired && gadget.status === 503) {
      await response.body?.cancel().catch(() => {});
      return gadget;
    }
    await gadget.body?.cancel().catch(() => {});
    return response;
  }

  private async gadgetSocket(accountId: string,
                             vm?: string): Promise<Response> {
    const result = await this.gadgets.connect(accountId, vm).catch(() => null);
    if (result?.kind === "ready") return result.socket;
    if (result?.kind === "unavailable") return json({ error: "managed_gadget_unavailable" }, 404);
    return json({ error: "managed_gadget_temporary" }, 503);
  }

  /** Only managed-channel Noise handshakes can confirm a successful pooled connection. */
  reportManagedHandshake(accountId: string,
                         ok: boolean): void {
    if (!this.isIsolated()) this.markPoolOutcome(accountId, ok);
  }

  private markPoolOutcome(accountId: string, ok: boolean) {
    const now = Date.now();
    if (ok) {
      this.ctx.storage.sql.exec(
        "UPDATE muse_accounts SET last_used_at=?, cooldown_until=0, success_count=success_count+1 WHERE id=?",
        now,
        accountId,
      );
    } else {
      this.ctx.storage.sql.exec(
        "UPDATE muse_accounts SET cooldown_until=?, fail_count=fail_count+1 WHERE id=?",
        now + COOLDOWN_MS,
        accountId,
      );
    }
  }

  private async dispatchPooledRequest(request: Request, path: string): Promise<Response> {
    this.ensurePrimaryAccountRow();
    const managed = path === MANAGED_MUSE_SOCKET;
    const channel = managed ? request.headers.get(MUSE_MANAGED_CHANNEL_HEADER) : null;
    if (channel !== null && !isManagedChannel(channel)) return json({ error: "invalid_managed_channel" }, 400);
    const excluded = new Set(managed ? request.headers.get(MUSE_EXCLUDED_ACCOUNTS_HEADER)?.split(",") : []);
    const enabledRows = this.ctx.storage.sql.exec<AccountRow>(
      "SELECT * FROM muse_accounts WHERE enabled=1 ORDER BY created_at ASC, id ASC",
    ).toArray().filter((account) => !excluded.has(account.id)
      && (channel === null || readManagedChannels(account.managed_channels).includes(channel)));

    if (enabledRows.length === 0) {
      return json({ ok: false, error: channel === null ? "no_enabled_accounts_in_pool" : "no_enabled_accounts_for_channel" }, 503);
    }
    if (enabledRows.length === 1) {
      const only = enabledRows[0];
      const res = await this.dispatchAccount(only.id, request, path);
      const ok = res.status === 101 || res.ok;
      if (!managed || !ok) this.markPoolOutcome(only.id, ok);
      return this.markManagedSocket(request, path, only.id, res);
    }

    const now = Date.now();
    const strategy = this.poolStrategy();
    const ready = enabledRows.filter((row) => (row.cooldown_until ?? 0) <= now);
    const cooling = enabledRows.filter((row) => (row.cooldown_until ?? 0) > now)
      .sort((a, b) => (a.cooldown_until ?? 0) - (b.cooldown_until ?? 0));

    let orderedReady = ready;
    if (strategy === "failover") {
      orderedReady = [...ready].sort((a, b) => (b.is_default - a.is_default) || (a.created_at - b.created_at));
    } else if (strategy === "lru") {
      orderedReady = [...ready].sort((a, b) => ((a.last_used_at ?? 0) - (b.last_used_at ?? 0)) || (a.created_at - b.created_at));
    } else if (strategy === "round_robin" && ready.length > 0) {
      const offset = this.rrCursor % ready.length;
      this.rrCursor = (this.rrCursor + 1) % 1_000_000;
      orderedReady = [...ready.slice(offset), ...ready.slice(0, offset)];
    }

    const sequence = [...orderedReady, ...cooling];
    let lastResponse: Response | null = null;
    for (const [index, row] of sequence.entries()) {
      // Never block the first healthy account on a backup's dashboard or rotation lock.
      const snapshot = await this.poolSnapshot(row.id).catch(() => null);
      if (!snapshot?.configured || snapshot.needs_login) {
        if (!managed || !this.gadgets.status(row.id).configured) continue;
      }
      if (!this.ctx.storage.sql.exec(
        "SELECT 1 FROM muse_accounts WHERE id=? AND generation=? AND enabled=1", row.id, row.generation,
      ).toArray().length) continue;
      const attempt = index === sequence.length - 1 ? request : request.clone();
      try {
        const response = await this.dispatchAccount(row.id, attempt, path,
          typeof snapshot?.vm_id === "string" ? snapshot.vm_id : undefined);
        const ok = response.status === 101 || response.ok;
        if (!managed || !ok) this.markPoolOutcome(row.id, ok);
        if (ok) return this.markManagedSocket(request, path, row.id, response);
        lastResponse = response;
      } catch {
        this.markPoolOutcome(row.id, false);
      }
    }
    return lastResponse ?? json({ ok: false, error: "no_healthy_accounts_in_pool" }, 503);
  }

  private async poolSnapshot(id: string) {
    const read = async () => {
      const response = id === PRIMARY_ACCOUNT_ID ? await this.controller.adminStatus()
        : await this.forwardToAccount(id, new Request("https://internal/credentials/status"));
      return response.json<{ configured?: boolean; needs_login?: boolean; vm_id?: string }>();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([read(), new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ACCOUNT_LOOKUP_TIMEOUT_MS);
      })]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private markManagedSocket(request: Request, path: string, id: string, response: Response) {
    if (response.status !== 101 || !response.webSocket || new URL(request.url).hostname !== "internal") return response;
    const managed = path === MANAGED_MUSE_SOCKET;
    const requestedVm = request.headers.get(MUSE_VM_HEADER);
    const matchingVm = !requestedVm || response.headers.get(MUSE_VM_HEADER) === requestedVm;
    const events = (managed || (path === "/ws" && id === PRIMARY_ACCOUNT_ID)) && matchingVm && !response.headers.has(MUSE_GADGET_HEADER)
      && request.headers.get(APPROVAL_EVENTS_HEADER) === "1" && this.approvalEventsEnabled();
    if (!managed && !events) return response;
    const headers = new Headers(response.headers);
    if (managed) headers.set(MUSE_ACCOUNT_HEADER, id);
    if (events) headers.set(APPROVAL_EVENTS_HEADER, "1");
    return new Response(null, { status: 101, webSocket: response.webSocket, headers });
  }

  /** Account candidates for read-only discovery of managed sessions created before ownership was stored. */
  managedAccountIds(): string[] {
    this.ensurePrimaryAccountRow();
    return this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM muse_accounts WHERE enabled=1 ORDER BY created_at,id")
      .toArray().map((row) => row.id);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === OPENCHAT_MEDIA_CONTENT) {
      const key = chatKey(this.env);
      if (url.hostname !== "internal" || request.method !== "GET" || this.isIsolated() || !key) return videoUnavailable();
      const id = await verifyVideoAccess(videoAccessToken(request), key);
      return id ? this.openChatVideos.response(id) : videoUnavailable();
    }
    if (path === OPENCHAT_KEY_PATH || path === OPENCHAT_KEY_REVEAL_PATH) {
      const key = chatKey(this.env);
      if (url.hostname !== "internal" || this.isIsolated() || !key) return json({ error: "not_found" }, 404);
      if (path === OPENCHAT_KEY_REVEAL_PATH) {
        if (request.method === "POST") {
          const revealed = await this.openChatKeys.reveal(key);
          return revealed ? json({ key: revealed }) : json({ error: "key_not_revealable" }, 409);
        }
        return json({ error: "not_found" }, 404);
      }
      if (request.method === "GET") return json(this.openChatKeys.status());
      if (request.method === "POST") {
        const issued = await this.openChatKeys.issue(key);
        return issued ? json({ issued: true, revealable: true, key: issued }, 201) : json({ error: "key_exists" }, 409);
      }
      if (request.method === "DELETE") {
        this.openChatKeys.revoke();
        return json({ issued: false, revealable: false });
      }
      return json({ error: "not_found" }, 404);
    }
    if (path === IOS_CHAT_PATH) {
      const key = chatKey(this.env);
      if (url.hostname !== "internal" || !["POST", "HEAD"].includes(request.method) || this.isIsolated() || !key) {
        return chatError(404, "not_found", "Chat API unavailable.");
      }
      const auth = request.headers.get("Authorization") ?? "";
      if (!await authorized(request, key)
          && !(auth.startsWith("Bearer mchat_ui_") && await this.openChatKeys.accepts(auth.slice(7)))) {
        return chatError(401, "invalid_api_key", "Invalid chat key.");
      }
      if (request.method === "HEAD") return new Response(null, { status: 204 });
      const origin = request.headers.get(OPENCHAT_ORIGIN_HEADER) ?? "";
      return serveChat(request, (prompt, signal, onText, options) => this.runIosChat(prompt, signal, onText, {
        ...options,
        publishVideo: origin ? (bytes) => this.openChatVideos.publish(bytes, key, origin) : undefined,
      }),
        signal => this.beginIosChat(signal));
    }
    if (path === MANAGED_MUSE_SOCKET && (url.hostname !== "internal" || request.method !== "GET")) {
      return json({ error: "not_found" }, 404);
    }
    if (request.headers.get("X-Muse-Internal-Isolated") === "1") {
      return this.isolatedRequest(request, path);
    }

    if (path === APPROVAL_MODE_PATH) {
      if (request.method === "POST") {
        const mode = request.headers.get("X-Muse-Approval-Mode");
        if (mode !== "allow_once" && mode !== "allow_always") return json({ error: "invalid_approval_mode" }, 400);
        this.record("automatic_approval_mode", mode);
      } else if (request.method !== "GET") return json({ error: "not_found" }, 404);
      return json({ mode: this.automaticApprovalMode(), enabled: this.env.AUTO_APPROVAL_ENABLED === "true",
        all: this.env.AUTO_APPROVAL_ALLOW_ALL === "true" });
    }

    if (path === "/admin/accounts") {
      if (request.method === "GET") return this.listAccounts();
      if (request.method === "POST") return this.mutateAccounts(request);
      return json({ error: "not_found" }, 404);
    }

    const requestedAccount = request.headers.get("X-Muse-Account")?.trim() || "";
    if (path === APPROVAL_GADGET_SOCKET) {
      if (url.hostname !== "internal" || request.method !== "GET" || !requestedAccount || !this.hasAccount(requestedAccount)) {
        return json({ error: "not_found" }, 404);
      }
      return this.gadgetSocket(requestedAccount, request.headers.get(MUSE_VM_HEADER) || undefined);
    }
    if (path === "/admin/gadget/probe" && request.method === "POST") {
      if (!requestedAccount || !this.hasAccount(requestedAccount)) return json({ error: "account_not_found" }, 404);
      const result = await this.gadgets.exclusive(requestedAccount, () => this.gadgets.probe(requestedAccount));
      return result ? json(result) : json({ error: "gadget_credentials_busy" }, 409);
    }
    if (path === "/admin/gadget") return this.manageGadget(request, requestedAccount);
    if (path === MANUAL_APPROVAL_LIST || MANUAL_APPROVAL_ALLOW.test(path)) {
      // A manual decision must stay on the account that owns the approval ID.
      const accountId = requestedAccount || PRIMARY_ACCOUNT_ID;
      this.ensurePrimaryAccountRow();
      if (!this.hasAccount(accountId)) return json({ error: "account_not_found" }, 404);
      return this.dispatchAccount(accountId, request, path);
    }
    if (path === MANAGED_MUSE_SOCKET) {
      if (!requestedAccount) return this.dispatchPooledRequest(request, path);
      this.ensurePrimaryAccountRow();
      const channel = request.headers.get(MUSE_MANAGED_CHANNEL_HEADER);
      if (channel !== null && !isManagedChannel(channel)) return json({ error: "invalid_managed_channel" }, 400);
      const row = this.ctx.storage.sql.exec<Pick<AccountRow, "enabled" | "managed_channels">>(
        "SELECT enabled,managed_channels FROM muse_accounts WHERE id=?", requestedAccount).toArray()[0];
      if (!row?.enabled || (channel !== null && !readManagedChannels(row.managed_channels).includes(channel))) {
        return json({ error: "managed_account_unavailable" }, 409);
      }
      return this.markManagedSocket(request, path, requestedAccount, await this.dispatchAccount(requestedAccount, request, path));
    }
    const isAccountAdminPath = ["/admin/cookie", "/admin/current-cookie", "/admin/renew", "/admin/probe-rpc"].includes(path);
    const isPoolExecutionPath = ["/ws", "/probe/worker-rpc", "/probe/cookie", "/credentials/refresh"].includes(path);
    const isAccountStatusPath = ["/credentials/status", "/cookie-health"].includes(path);

    if (requestedAccount) {
      if (!this.hasAccount(requestedAccount)) {
        return json({ error: "account_not_found" }, 404);
      }
      // Targeted manual scans run directly on the isolated DO. Do not retain pre-scan coverage.
      if (requestedAccount !== PRIMARY_ACCOUNT_ID && request.method === "POST"
          && (path === "/admin/approvals/poll" || path === "/approvals/poll")) {
        try { return await this.dispatchAccount(requestedAccount, request, path); }
        finally { await this.resumeApprovalPolling(requestedAccount); }
      }
      const response = await this.dispatchAccount(requestedAccount, request, path);
      if (requestedAccount !== PRIMARY_ACCOUNT_ID && path === "/admin/cookie" && request.method === "POST" && response.ok) {
        await this.resumeApprovalPolling(requestedAccount);
      }
      return response;
    }

    if (isPoolExecutionPath) {
      return this.dispatchPooledRequest(request, path);
    }

    if (isAccountAdminPath || isAccountStatusPath) {
      const targetAccount = this.defaultAccountId();
      if (targetAccount !== PRIMARY_ACCOUNT_ID && this.hasAccount(targetAccount)) {
        const forwarded = await this.forwardToAccount(targetAccount, request);
        if (forwarded.ok && path === "/admin/cookie" && request.method === "POST") await this.resumeApprovalPolling(targetAccount);
        if (forwarded.ok && ["/admin/cookie", "/admin/renew"].includes(path)) {
          const payload = await forwarded.json<Record<string, unknown>>().catch(() => null);
          if (payload) {
            const [renewal, approval] = await Promise.all([
              this.serviceStatus("/renewal/scheduled-status", true).catch(() => null),
              this.serviceStatus("/approvals/status").catch(() => null),
            ]);
            return json({ ...payload, renewal: renewal ?? payload.renewal, approval: approval ?? payload.approval });
          }
        }
        return forwarded;
      }
    }

    return this.handleAccountLocal(request, path);
  }

  private async beginIosChat(signal: AbortSignal) {
    const release = await this.iosChats.acquire(signal);
    if (!release) return null;
    const now = Date.now();
    const minute = Math.floor(now / 60_000);
    const previous = this.event<{ minute: number; count: number }>("ios_chat_budget");
    const count = previous?.minute === minute ? previous.count : 0;
    if (count >= 6) {
      release();
      return { rateLimited: true as const, retrySeconds: Math.ceil((60_000 - now % 60_000) / 1000) };
    }
    try { this.record("ios_chat_budget", { minute, count: count + 1 }); }
    catch (error) { release(); throw error; }
    return release;
  }

  private async runIosChat(prompt: string, signal: AbortSignal, onText: (text: string) => void, options: MuseOutputOptions) {
    signal.throwIfAborted();
    // A text-only call, cancellation or a Muse message error is not a Cookie failure.
    const result = await this.controller.useRpc(async (rpc) => {
      try { return { text: await runMuseChat(rpc, prompt, signal, onText, undefined, options) }; }
      catch (error) { return { error }; }
    });
    if ("error" in result) throw result.error;
    return result.text;
  }

  private async manageGadget(request: Request, requestedAccount: string): Promise<Response> {
    if (request.method !== "GET" && request.method !== "POST") return json({ error: "not_found" }, 404);
    this.ensurePrimaryAccountRow();
    const id = requestedAccount || this.defaultAccountId();
    const sql = this.ctx.storage.sql;
    const account = sql.exec<{ created_at: number; generation: number }>("SELECT created_at,generation FROM muse_accounts WHERE id=? AND deleting=0", id).toArray()[0];
    if (!account) return json({ error: "account_not_found" }, 404);

    if (request.method === "GET") return json(this.gadgets.status(id));

    try {
      const credentials = await readGadgetInput(request);
      const response = await this.gadgets.exclusive(id, async () => {
        const result = await verifyGadget(credentials);
        if (!result.ok) return json(result, 502);
        if (account.generation !== this.activeGeneration(id)) return json({ error: "account_generation_conflict" }, 409);
        const saved = this.gadgets.saveImport(id, account.created_at, credentials);
        if (saved !== "saved") return json({ error: saved }, saved === "account_not_found" ? 404 : 409);
        await this.resumeApprovalPolling(id);
        return json(this.gadgets.status(id));
      });
      return response ?? json({ error: "gadget_credentials_busy" }, 409);
    } catch (error) {
      if (error instanceof AdminInputError) return json({ error: error.code }, error.status);
      throw error;
    }
  }

  /** Reuse the scheduled watchdog for isolated maintenance; older versions returned void. */
  async renewDueGadgets(): Promise<boolean> {
    if (this.isIsolated()) return false;
    try { OpenChatVideos.pruneExisting(this.ctx.storage); }
    catch { console.warn(JSON.stringify({ event: "openchat_video_cleanup_failed" })); }
    await Promise.all([
      this.gadgets.renewDue(),
      this.ensureAlarm().catch(() => { console.warn(JSON.stringify({ event: "approval_alarm_watchdog_failed" })); }),
    ]);
    return true;
  }

  private async accountStatusSnapshot(accountId: string): Promise<Record<string, unknown>> {
    if (accountId === PRIMARY_ACCOUNT_ID) {
      const res = await this.dashboard(await this.controller.adminStatus());
      return res.json<Record<string, unknown>>();
    }
    const res = await this.forwardToAccount(accountId, new Request("https://internal/admin/cookie", { method: "GET" }));
    return res.json<Record<string, unknown>>().catch(() => ({ configured: false, ok: false, needs_login: false }));
  }

  private async listAccounts(): Promise<Response> {
    this.ensurePrimaryAccountRow();
    const now = Date.now();
    const rows = this.ctx.storage.sql.exec<AccountRow & { gadget_verified_at: number | null; gadget_refreshed_at: number | null; gadget_refresh_error: string | null }>(
      `SELECT accounts.*, gadget.verified_at AS gadget_verified_at, gadget.last_refreshed_at AS gadget_refreshed_at,
       gadget.refresh_error AS gadget_refresh_error FROM muse_accounts accounts
       LEFT JOIN gadget_credentials gadget ON gadget.account_id=accounts.id ORDER BY accounts.created_at ASC, accounts.id ASC`,
    ).toArray();
    const accounts = await Promise.all(rows.map(async (row) => {
      const snap: Record<string, unknown> = row.deleting ? {} : await this.accountStatusSnapshot(row.id).catch(() => ({}));
      return {
        id: row.id,
        label: row.label,
        is_default: row.is_default === 1,
        enabled: row.enabled === 1,
        deleting: Boolean(row.deleting),
        managed_channels: readManagedChannels(row.managed_channels),
        last_used_at: row.last_used_at || null,
        cooldown_until: (row.cooldown_until && row.cooldown_until > now) ? row.cooldown_until : null,
        success_count: row.success_count ?? 0,
        fail_count: row.fail_count ?? 0,
        created_at: row.created_at,
        configured: Boolean(snap.configured),
        ok: Boolean(snap.ok),
        needs_login: Boolean(snap.needs_login),
        vm_id: snap.vm_id ?? null,
        last_verified_at: snap.last_verified_at ?? null,
        last_imported_at: snap.last_imported_at ?? null,
        gadget_verified_at: row.gadget_verified_at,
        gadget_refreshed_at: row.gadget_refreshed_at,
        gadget_refresh_error: row.gadget_refresh_error,
        last_error: snap.last_error ?? null,
        renewal: snap.renewal ?? null,
      };
    }));
    const isVmSleeping = (snap: Record<string, unknown>) => {
      const err = snap.last_error as { stage?: string; upstream_status?: number } | null | undefined;
      return Boolean(
        snap.configured
        && !snap.needs_login
        && err?.stage === "websocket"
        && (err.upstream_status === 502 || err.upstream_status === 503 || err.upstream_status === 504),
      );
    };
    const stats = {
      total: accounts.length,
      enabled: accounts.filter((a) => a.enabled).length,
      healthy: accounts.filter((a) => a.enabled && !a.needs_login && !a.cooldown_until && (a.ok || isVmSleeping(a))).length,
      needs_login: accounts.filter((a) => a.needs_login).length,
      cooling: accounts.filter((a) => Boolean(a.cooldown_until)).length,
    };
    return json({
      default_account: this.defaultAccountId(),
      pool_strategy: this.poolStrategy(),
      stats,
      accounts,
    });
  }

  private async createSingleAccount(params: {
    label: string;
    rawId?: string;
    cookiePayload?: unknown;
    enabled?: boolean;
    setDefault?: boolean;
    managedChannels?: unknown;
  }): Promise<{ ok: true; id: string } | { ok: false; response: Response; error: string }> {
    const count = this.ctx.storage.sql.exec<{ count: number }>("SELECT COUNT(*) count FROM muse_accounts").one().count + this.creating.size;
    if (count >= MAX_ACCOUNTS) {
      return { ok: false, response: json({ error: "account_limit_reached" }, 409), error: "account_limit_reached" };
    }
    const channels = params.managedChannels === undefined ? undefined : parseManagedChannels(params.managedChannels);
    if (channels === null) {
      return { ok: false, response: json({ error: "invalid_managed_channels" }, 400), error: "invalid_managed_channels" };
    }
    const label = params.label.trim();
    if (!label || label.length > 40) {
      return { ok: false, response: json({ error: "invalid_account_label" }, 400), error: "invalid_account_label" };
    }
    const rawId = (params.rawId ?? "").trim().toLowerCase();
    const suffix = Math.random().toString(36).slice(2, 6);
    const id = rawId || ("account-" + (count + 1) + "-" + Date.now().toString(36).slice(-3) + suffix.slice(0, 2));
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) {
      return { ok: false, response: json({ error: "invalid_account_id" }, 400), error: "invalid_account_id" };
    }
    if (this.creating.has(id) || this.ctx.storage.sql.exec("SELECT 1 FROM muse_accounts WHERE id=?", id).toArray().length) {
      return { ok: false, response: json({ error: "account_already_exists" }, 409), error: "account_already_exists" };
    }

    const initialCookie = typeof params.cookiePayload === "string"
      ? params.cookiePayload.trim()
      : (params.cookiePayload && typeof params.cookiePayload === "object")
        ? JSON.stringify(params.cookiePayload)
        : "";

    // The coordinator is a singleton. Reserve both ID and capacity before any await.
    // A restart releases reservations. A durable counter fences late writes from abandoned imports.
    const generation = (this.event<number>("account_sequence") ?? 0) + 1;
    this.record("account_sequence", generation);
    this.creating.set(id, generation);
    try {
      const init = await this.forwardToAccount(id, new Request("https://internal/admin/internal-init", { method: "POST" }), generation);
      // A still-running older account object may acknowledge init without resetting its previous jar.
      const initialized = init.ok ? await init.json<{ ok?: boolean; generation?: number }>().catch(() => null) : null;
      if (!initialized?.ok || initialized.generation !== generation) {
        return { ok: false, response: json({ error: "account_init_failed" }, 503), error: "account_init_failed" };
      }
      if (initialCookie) {
        const verifyRes = await this.forwardToAccount(id, new Request("https://internal/admin/cookie", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cookie: initialCookie }),
        }), generation);
        if (!verifyRes.ok) return { ok: false, response: verifyRes, error: "cookie_not_saved" };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO muse_accounts (id,label,enabled,created_at,managed_channels,generation) VALUES (?,?,?,?,?,?)",
        id, label, initialCookie && params.enabled !== false ? 1 : 0, Date.now(),
        channels === undefined ? null : JSON.stringify(channels), generation,
      );
    } finally {
      this.creating.delete(id);
    }
    if (params.setDefault === true && initialCookie) {
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET is_default = CASE WHEN id=? THEN 1 ELSE 0 END, enabled = CASE WHEN id=? THEN 1 ELSE enabled END", id, id);
      await this.notifyManagedReconnect();
    }
    if (initialCookie && (params.enabled !== false || params.setDefault)) await this.resumeApprovalPolling(id);
    return { ok: true, id };
  }

  private async mutateAccounts(request: Request): Promise<Response> {
    this.ensurePrimaryAccountRow();
    let body: Record<string, unknown>;
    try {
      const text = await request.text();
      if (text.length > 200_000) return json({ error: "payload_too_large" }, 413);
      body = JSON.parse(text) as Record<string, unknown>;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "invalid_account_payload" }, 400);
    } catch {
      return json({ error: "invalid_account_payload" }, 400);
    }
    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (action === "create") {
      const res = await this.createSingleAccount({
        label: typeof body.label === "string" ? body.label : "",
        rawId: typeof body.id === "string" ? body.id : undefined,
        cookiePayload: body.cookie,
        enabled: body.enabled !== false,
        setDefault: body.set_default === true,
        managedChannels: body.managed_channels,
      });
      if (!res.ok) return res.response;
      return this.listAccounts();
    }

    if (action === "batch_create") {
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (!rawItems.length || rawItems.length > MAX_ACCOUNTS) {
        return json({ error: "invalid_batch_items" }, 400);
      }
      const created: Array<{ id: string; label: string }> = [];
      const failed: Array<{ label: string; error: string }> = [];
      for (const item of rawItems) {
        if (!item || typeof item !== "object") {
          failed.push({ label: "未知项", error: "invalid_item" });
          continue;
        }
        const rec = item as Record<string, unknown>;
        const label = typeof rec.label === "string" ? rec.label.trim() : "";
        const res = await this.createSingleAccount({
          label,
          rawId: typeof rec.id === "string" ? rec.id : undefined,
          cookiePayload: rec.cookie,
          enabled: rec.enabled !== false,
          setDefault: false,
          managedChannels: rec.managed_channels,
        });
        if (res.ok) {
          created.push({ id: res.id, label });
        } else {
          failed.push({ label: label || "未命名", error: res.error });
        }
      }
      const listData = await (await this.listAccounts()).json<Record<string, unknown>>();
      return json({ ...listData, batch_result: { created, failed } });
    }

    if (action === "set_managed_channels") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || !this.hasAccount(id)) return json({ error: "account_not_found" }, 404);
      const channels = parseManagedChannels(body.managed_channels);
      if (!channels) return json({ error: "invalid_managed_channels" }, 400);
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET managed_channels=? WHERE id=?", JSON.stringify(channels), id);
      return this.listAccounts();
    }

    if (action === "toggle") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || !this.hasAccount(id)) return json({ error: "account_not_found" }, 404);
      const nextEnabled = body.enabled === true ? 1 : 0;
      if (nextEnabled === 1) {
        const generation = this.activeGeneration(id);
        const snap = await this.accountStatusSnapshot(id);
        if (generation === undefined || this.activeGeneration(id) !== generation) return json({ error: "account_generation_conflict" }, 409);
        if (!snap.configured && !this.gadgets.status(id).configured) return json({ error: "account_cookie_not_configured" }, 409);
      }
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET enabled=?, cooldown_until=0 WHERE id=?", nextEnabled, id);
      if (nextEnabled) await this.resumeApprovalPolling(id);
      await this.notifyManagedReconnect();
      return this.listAccounts();
    }

    if (action === "set_strategy") {
      const strategy = typeof body.strategy === "string" ? body.strategy.trim() : "";
      if (strategy !== "failover" && strategy !== "round_robin" && strategy !== "lru") {
        return json({ error: "invalid_pool_strategy" }, 400);
      }
      this.record("pool_config", { strategy });
      return this.listAccounts();
    }

    if (action === "clear_cooldown") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || !this.hasAccount(id)) return json({ error: "account_not_found" }, 404);
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET cooldown_until=0 WHERE id=?", id);
      return this.listAccounts();
    }

    if (action === "renew_all") {
      const rows = this.ctx.storage.sql.exec<AccountRow>(
        "SELECT id, label, enabled FROM muse_accounts ORDER BY created_at ASC, id ASC",
      ).toArray().filter((r) => r.enabled === 1);
      const started = Date.now();
      const results = await Promise.all(rows.map(async (row) => {
        try {
          if (row.id === PRIMARY_ACCOUNT_ID) {
            const r = await this.controller.refresh();
            await this.checkCookieExpiryAlert(rows.length > 1 ? row.label : undefined);
            return { id: row.id, label: row.label, ok: Boolean(r.ok) };
          }
          const resp = await this.forwardToAccount(row.id, new Request("https://internal/admin/internal-scheduled-renew", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ scheduledTime: started, cron: "manual_admin", accountLabel: row.label }),
          }));
          const payload = await resp.json<{ ok?: boolean }>().catch(() => ({ ok: false }));
          return { id: row.id, label: row.label, ok: Boolean(payload.ok) };
        } catch {
          return { id: row.id, label: row.label, ok: false };
        }
      }));
      const accountsOk = results.filter((r) => r.ok).length;
      const summaryResult = {
        ok: results.length === 0 ? true : accountsOk === results.length,
        accounts_total: results.length,
        accounts_ok: accountsOk,
        per_account: results,
      };
      this.record("manual_renewal", {
        source: "manual_admin",
        scheduled_time: started,
        cron: "manual_admin",
        started_at: started,
        completed_at: Date.now(),
        result: summaryResult,
      });
      const listData = await (await this.listAccounts()).json<Record<string, unknown>>();
      return json({ ...listData, renew_result: results });
    }

    if (action === "activate") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (!id || !this.hasAccount(id)) return json({ error: "account_not_found" }, 404);
      const generation = this.activeGeneration(id);
      const snap = await this.accountStatusSnapshot(id);
      if (generation === undefined || this.activeGeneration(id) !== generation) return json({ error: "account_generation_conflict" }, 409);
      if (!snap.configured && !this.gadgets.status(id).configured) return json({ error: "account_cookie_not_configured" }, 409);
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET is_default = CASE WHEN id=? THEN 1 ELSE 0 END, enabled = CASE WHEN id=? THEN 1 ELSE enabled END", id, id);
      await this.resumeApprovalPolling(id);
      await this.notifyManagedReconnect();
      return this.listAccounts();
    }

    if (action === "rename") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      const label = typeof body.label === "string" ? body.label.trim() : "";
      if (!id || !this.hasAccount(id)) return json({ error: "account_not_found" }, 404);
      if (!label || label.length > 40) return json({ error: "invalid_account_label" }, 400);
      this.ctx.storage.sql.exec("UPDATE muse_accounts SET label=? WHERE id=?", label, id);
      return this.listAccounts();
    }

    if (action === "delete") {
      const id = typeof body.id === "string" ? body.id.trim() : "";
      if (id === PRIMARY_ACCOUNT_ID) return json({ error: "cannot_delete_primary_account" }, 400);
      if (this.defaultAccountId() === id) return json({ error: "cannot_delete_active_default_account" }, 409);
      const row = this.ctx.storage.sql.exec<{ generation: number }>(
        "UPDATE muse_accounts SET deleting=1,enabled=0,cooldown_until=0 WHERE id=? RETURNING generation", id,
      ).toArray()[0];
      if (!row) return json({ error: "account_not_found" }, 404);
      const result = await this.forwardToAccount(id, new Request("https://internal/admin/internal-wipe", { method: "POST" }), row.generation)
        .then((response) => response.ok ? response.json<{ ok?: boolean; generation?: number }>() : null)
        .catch(() => null);
      // Failed cleanup remains disabled and can be retried even after a coordinator restart.
      if (!result?.ok || result.generation !== row.generation) {
        await this.notifyManagedReconnect();
        return json({ error: "account_cleanup_failed" }, 503);
      }
      this.ctx.storage.sql.exec("DELETE FROM muse_accounts WHERE id=? AND generation=? AND deleting=1", id, row.generation);
      this.invalidateApprovalCheck(id);
      await this.notifyManagedReconnect();
      return this.listAccounts();
    }

    return json({ error: "unsupported_account_action" }, 400);
  }

  private async notifyManagedReconnect() {
    if (this.env.MANAGED_CHANNELS_ENABLED !== "true" || !this.env.MOBILE) return;
    try {
      const primary = this.env.MOBILE.getByName("channels");
      const reconnect = (slot: string) => this.env.MOBILE.getByName(slot).fetch(new Request("https://internal/admin/managed/reconnect-muse", {
        method: "POST",
      }));
      await Promise.allSettled([reconnect("channels"), primary.listManagedBots().then((bots) =>
        Promise.allSettled(bots.map(({ slot }) => reconnect(slot))))]);
    } catch { /* Non-fatal if managed channels are idle. */ }
  }

  /** Cron invokes only renewal; no chat or user task is submitted. */
  refresh() { return this.controller.refresh(); }

  private channelSnapshot(): { at: number; data: ChannelHealthReport } | null {
    return this.event<{ at: number; data: ChannelHealthReport }>("channel_health");
  }

  private saveChannels(data: ChannelHealthReport) {
    this.record("channel_health", { at: Date.now(), data });
    return data;
  }

  private async channels() {
    const cache = this.channelSnapshot();
    if (cache && Date.now() - cache.at < 15_000) return cache.data;
    this.channelProbe ??= this.controller.useRpc(inspectChannels)
      .catch(() => unknownChannels())
      .then((data) => this.saveChannels(data))
      .finally(() => { this.channelProbe = undefined; });
    return this.channelProbe;
  }

  /** Add the existing service summaries only to authenticated management responses. */
  private async dashboard(response: Response) {
    if (!response.ok) return response;
    const [credentials, renewal, approval] = await Promise.all([
      response.json<Record<string, unknown>>(),
      this.serviceStatus("/renewal/scheduled-status", true).catch(() => null),
      this.serviceStatus("/approvals/status").catch(() => null),
    ]);
    return json({ ...credentials, renewal, approval });
  }

  private async serviceStatus(path: string, dashboard = false) {
    const kind = path === "/approvals/status" ? "approval_poll" : "scheduled_renewal";
    const latest = this.event<Record<string, unknown>>(kind);
    if (kind === "scheduled_renewal") {
      // Legacy versions stored manual runs in this same key. Never publish them as Cron evidence.
      const scheduled = latest?.cron === "manual_admin" ? null : latest;
      const manual = dashboard ? this.event<Record<string, unknown>>("manual_renewal") : null;
      const last = manual && Number(manual.completed_at) >= Number(scheduled?.completed_at ?? 0) ? manual : scheduled;
      return {
        trigger: last?.cron === "manual_admin" ? "manual_admin" : "cloudflare_cron",
        daily_cron_utc: "54 20 * * *",
        last_event: last,
      };
    }
    const localSummary = this.ctx.storage.sql.exec<{ state: string; count: number }>(
      "SELECT state,count FROM approval_totals WHERE count>0 ORDER BY state",
    ).toArray();
    const totalAccepted = typeof latest?.total_accepted === "number" ? latest.total_accepted : null;
    const summary = totalAccepted === null
      ? localSummary
      : (() => {
        const rest = localSummary.filter((s) => s.state !== "rpc_accepted");
        return totalAccepted > 0 ? [{ state: "rpc_accepted", count: totalAccepted }, ...rest] : rest;
      })();
    return {
      enabled: this.env.AUTO_APPROVAL_ENABLED === "true",
      next_alarm_at: await this.ctx.storage.getAlarm(),
      last_event: latest,
      primary_event: this.event<Record<string, unknown>>("primary_approval_event"),
      decisions: summary,
    };
  }
  private event<T>(kind: string): T | null {
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM service_events WHERE kind=?", kind).toArray()[0];
    return row ? JSON.parse(row.value) as T : null;
  }
  private record(kind: string, value: unknown) {
    this.ctx.storage.sql.exec("INSERT INTO service_events VALUES (?,?) ON CONFLICT(kind) DO UPDATE SET value=excluded.value", kind, JSON.stringify(value));
  }
  private approvalPollIntervalMs() {
    const raw = Number((this.env as Env & { AUTO_APPROVAL_POLL_MS?: string }).AUTO_APPROVAL_POLL_MS);
    if (Number.isFinite(raw) && raw >= 15_000 && raw <= 300_000) return Math.floor(raw);
    return 30_000;
  }
  /** A disconnect and a slow alarm can otherwise read the same deadline and overwrite each other. */
  private async scheduleApprovalAlarm(deadline: number, missingOnly = false) {
    const schedule = async () => {
      const current = await this.ctx.storage.getAlarm();
      if (current === null || (!missingOnly && current > deadline)) await this.ctx.storage.setAlarm(deadline);
    };
    const pending = this.schedulingApproval ? this.schedulingApproval.then(schedule, schedule) : schedule();
    this.schedulingApproval = pending;
    try { await pending; }
    finally { if (this.schedulingApproval === pending) this.schedulingApproval = undefined; }
  }

  /** Restore approval polling when the Worker watchdog finds the alarm missing. */
  async ensureAlarm(): Promise<void> {
    if (this.isIsolated()) return;
    if (this.env.AUTO_APPROVAL_ENABLED === "true") await this.scheduleApprovalAlarm(Date.now() + 10_000, true);
  }
  private hasAlertRetries() {
    // Cookie expiry alerts have no expiry of their own; they also need the fast retry cadence.
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM alert_retries WHERE expires IS NULL OR expires>? LIMIT 1", Date.now(),
    ).toArray().length > 0;
  }

  /** Retry only a known routing rejection, never a transport failure or an ambiguous delivery receipt. */
  private async pushAlert(id: string, text: string, first: boolean, expires: number | null = null) {
    try {
      const sql = this.ctx.storage.sql;
      if (!first) {
        const retry = sql.exec<{ text: string }>(
          "DELETE FROM alert_retries WHERE id=? AND due<=? RETURNING text", id, Date.now(),
        ).toArray()[0];
        if (!retry) return;
        text = retry.text;
      }
      if (expires !== null && expires <= Date.now()) return;
      if (this.env.MANAGED_CHANNELS_ENABLED === "true" && this.env.MOBILE) {
        let pushId = id;
        if (id.length > 128) {
          const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
          pushId = "alert-" + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        }
        const response = await this.env.MOBILE.getByName("channels").fetch(new Request("https://internal/managed/push", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: pushId, channel: "auto", text }),
        }));
        if (response.status !== 403 && response.status !== 409) {
          await response.body?.cancel();
          return;
        }
        const result = await response.json<{ error?: string }>();
        if (!["no_push_channel_available", "channel_not_enabled", "recipient_not_allowed", "weixin_context_unavailable"].includes(result.error ?? "")) return;
      }
      sql.exec("INSERT OR REPLACE INTO alert_retries VALUES (?,?,?,?)", id, text, Date.now() + ALERT_RETRY_MS, expires);
    } catch { /* Unknown receipt: keep the claim. Alerts must not disrupt the caller. */ }
  }

  private async checkCookieExpiryAlert(accountLabel?: string) {
    const state = await this.controller.publicCookieState().catch(() => "unverified");
    const alerted = this.event<{ id?: string }>("cookie_expired_alert");
    if (state === "needs_login") {
      if (alerted && !alerted.id) return; // Previously claimed by a version without retry tracking.
      const id = alerted?.id ?? "cookie-expired-" + crypto.randomUUID();
      if (!alerted) this.record("cookie_expired_alert", { at: Date.now(), id });
      const suffix = accountLabel ? `（账号：${accountLabel}）` : "";
      await this.pushAlert(id, `⚠️ Muse Cookie 已过期（401）${suffix}，请登录管理台 /admin 重新导入新 Cookie。`, !alerted);
    } else if (state === "healthy" && alerted) {
      if (alerted.id) this.ctx.storage.sql.exec("DELETE FROM alert_retries WHERE id=?", alerted.id);
      this.ctx.storage.sql.exec("DELETE FROM service_events WHERE kind='cookie_expired_alert'");
    }
  }

  async scheduledRenewal(scheduledTime: number, cron: string, accountLabel?: string) {
    const started = Date.now();
    const isolated = this.isIsolated();
    if (isolated || cron === "manual_admin") {
      const result = await this.controller.refresh();
      const manual = cron === "manual_admin";
      this.record(manual ? "manual_renewal" : "scheduled_renewal", {
        source: manual ? "manual_admin" : "cloudflare_scheduled",
        scheduled_time: scheduledTime,
        cron,
        started_at: started,
        completed_at: Date.now(),
        result,
      });
      await this.checkCookieExpiryAlert(isolated ? accountLabel : undefined);
      if (!isolated) await this.ensureAlarm();
      return result;
    }

    this.ensurePrimaryAccountRow();
    const enabledAccounts = this.ctx.storage.sql.exec<AccountRow>(
      "SELECT id, label FROM muse_accounts WHERE enabled = 1 ORDER BY created_at ASC, id ASC",
    ).toArray();

    // 仅存在主账号且已开启时，保持原有单账号返回结构与零额外 DO 请求
    if (enabledAccounts.length === 1 && enabledAccounts[0].id === PRIMARY_ACCOUNT_ID) {
      const result = await this.controller.refresh();
      const fullResult = { ...result, accounts_total: 1, accounts_ok: result.ok ? 1 : 0 };
      this.record("scheduled_renewal", {
        source: "cloudflare_scheduled",
        scheduled_time: scheduledTime,
        cron,
        started_at: started,
        completed_at: Date.now(),
        result: fullResult,
      });
      await this.checkCookieExpiryAlert();
      await this.ensureAlarm();
      return fullResult;
    }

    const perAccount = await Promise.all(
      enabledAccounts.map(async (row) => {
        try {
          if (row.id === PRIMARY_ACCOUNT_ID) {
            const r = await this.controller.refresh();
            await this.checkCookieExpiryAlert(row.label);
            return { id: row.id, label: row.label, ok: Boolean(r.ok) };
          }
          const resp = await this.forwardToAccount(row.id, new Request("https://internal/admin/internal-scheduled-renew", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ scheduledTime, cron, accountLabel: row.label }),
          }));
          const payload = await resp.json<{ ok?: boolean }>().catch(() => ({ ok: false }));
          return { id: row.id, label: row.label, ok: Boolean(payload.ok) };
        } catch {
          return { id: row.id, label: row.label, ok: false };
        }
      }),
    );

    const accountsOk = perAccount.filter((a) => a.ok).length;
    const failedAccounts = perAccount.filter((a) => !a.ok).map((a) => a.id);
    const summaryResult = {
      ok: perAccount.length === 0 ? true : accountsOk === perAccount.length,
      accounts_total: perAccount.length,
      accounts_ok: accountsOk,
      last_error: failedAccounts.length ? { stage: "pool_renewal", failed_accounts: failedAccounts } : null,
      per_account: perAccount,
    };
    this.record("scheduled_renewal", {
      source: "cloudflare_scheduled",
      scheduled_time: scheduledTime,
      cron,
      started_at: started,
      completed_at: Date.now(),
      result: summaryResult,
    });
    await this.ensureAlarm();
    return summaryResult;
  }

  /** Only the coordinator stores the pool-wide setting. Read it at decision time, including on isolated accounts. */
  automaticApprovalMode(): ApprovalMode {
    return this.event<string>("automatic_approval_mode") === "allow_always" ? "allow_always" : "allow_once";
  }

  private localAcceptedCount(): number {
    const row = this.ctx.storage.sql.exec<{ count: number }>(
      "SELECT count FROM approval_totals WHERE state='rpc_accepted'",
    ).toArray()[0];
    return row?.count ?? 0;
  }

  private approvalDecision(id: string): ApprovalDecisionState | null {
    return this.ctx.storage.sql.exec<{ state: ApprovalDecisionState }>(
      "SELECT state FROM approval_decisions WHERE id=?", id,
    ).toArray()[0]?.state ?? null;
  }

  private decisionAudit(): DecisionAudit {
    const sql = this.ctx.storage.sql;
    return {
      claim: (id, host, port, mode) => this.ctx.storage.transactionSync(() => {
        const claimed = sql.exec(
          "INSERT OR IGNORE INTO approval_decisions VALUES (?,'decision_unknown',?,?,?,NULL) RETURNING id", id, host, port, Date.now(),
        ).toArray().length === 1;
        if (claimed && mode === "allow_always") sql.exec("INSERT INTO permanent_approvals VALUES (?)", id);
        return claimed;
      }),
      accepted: (id) => { sql.exec("UPDATE approval_decisions SET state='rpc_accepted',finished=? WHERE id=?", Date.now(), id); },
    };
  }

  /** Changing transport is safe only before the approval operation starts. Keep the audit on its own account DO. */
  private async useApprovalRpc<T>(operation: (rpc: MuseRpc, vm?: string) => Promise<T>): Promise<T> {
    let started = false;
    try {
      return await this.controller.useRpc((rpc, vm) => {
        started = true;
        return operation(rpc, vm);
      });
    } catch (error) {
      if (started) throw error;
      const isolated = this.isIsolated();
      const account = isolated ? this.event<{ account?: string }>("isolated_account")?.account : PRIMARY_ACCOUNT_ID;
      if (!account) throw error;
      const status = await (await this.controller.adminStatus()).json<{ vm_id?: string }>();
      const vm = (isolated ? undefined : this.env.MUSE_VM_ID) || status.vm_id;
      const headers = new Headers({ Upgrade: "websocket", [MUSE_ACCOUNT_HEADER]: account });
      if (vm) headers.set(MUSE_VM_HEADER, vm);
      const response = isolated ? await this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).fetch(
        new Request("https://internal" + APPROVAL_GADGET_SOCKET, { headers }),
      ) : await this.gadgetSocket(account, vm);
      if (!response.webSocket) throw error;
      if (vm && response.headers.get(MUSE_VM_HEADER) !== vm) {
        response.webSocket.accept();
        response.webSocket.close(1000, "Approval VM mismatch");
        throw error;
      }
      const rpc = await MuseRpc.connect(response.webSocket);
      try { return await operation(rpc, response.headers.get(MUSE_VM_HEADER) || undefined); }
      finally { rpc.close(); }
    }
  }

  private async manualPendingApprovals(request: Request): Promise<Response> {
    const after = request.headers.get(APPROVAL_AFTER_HEADER);
    if (after !== null && !validApprovalId(after)) return json({ error: "invalid_approval_cursor" }, 400);
    const limit = request.headers.get(APPROVAL_LIMIT_HEADER) === "5" ? 5 : 20;
    try {
      const result = await this.useApprovalRpc(async (rpc) => {
        const rows = await pendingApprovalRows(rpc);
        const records = new Map<string, Record<string, unknown>>();
        for (const row of rows) {
          const record = unwrapRecord(row);
          const id = record.approval_id;
          if (validApprovalId(id)) records.set(id, record);
        }
        // IDs give the cursor a stable boundary when earlier rows are resolved between pages.
        const candidates = [...records.keys()].filter((id) => after === null || id > after).sort();
        const page = candidates.slice(0, limit);
        const details = await Promise.allSettled(page.map(async (id) => {
          const known = pendingApproval(records.get(id)!);
          if (known) return known;
          const detail = unwrapRecord(await rpc.call(`/approvals/${encodeURIComponent(id)}`, 1));
          return detail.approval_id === id ? pendingApproval(detail) : null;
        }));
        const approvals = details.flatMap((entry) => entry.status === "fulfilled" && entry.value
          ? [{ ...entry.value, decision: this.approvalDecision(entry.value.id) }]
          : []);
        return {
          approvals,
          partial: details.some((entry) => entry.status === "rejected"),
          next_cursor: candidates.length > page.length ? page.at(-1) : null,
        };
      });
      return json(result);
    } catch {
      return json({ error: "approval_list_unavailable" }, 502);
    }
  }

  private async manuallyApprove(id: string, mode: ApprovalMode): Promise<Response> {
    const outcome = () => {
      const state = this.approvalDecision(id);
      if (!state) return null;
      const permanent = this.ctx.storage.sql.exec("SELECT 1 FROM permanent_approvals WHERE id=?", id).toArray().length > 0;
      const attempted = permanent ? "allow_always" : "allow_once";
      if (attempted !== mode) return json({ state: "different_mode", mode: attempted, outcome: state }, 409);
      return json({ state }, state === "rpc_accepted" ? 200 : 409);
    };
    const previous = outcome();
    if (previous) return previous;
    try {
      const state = await this.useApprovalRpc(async (rpc) => {
        const response = await rpc.call(`/approvals/${encodeURIComponent(id)}`, 1).catch((error: unknown) => {
          if (error instanceof Error && ["rpc_http_404", "rpc_http_410"].includes(error.message)) return null;
          throw error;
        });
        const detail = unwrapRecord(response);
        const approval = pendingApproval(detail);
        if (approval?.id !== id) return "not_pending";
        if (detail.status === undefined) {
          const rows = await pendingApprovalRows(rpc);
          if (!rows.some((row) => unwrapRecord(row).approval_id === id) || approval.expiresAt <= Date.now()) return "not_pending";
        }
        return submitApproval(rpc, approval, this.decisionAudit(), mode);
      });
      return outcome() ?? json({ state }, 409);
    } catch {
      // A failure during transport teardown can occur after the decision has been attempted.
      return outcome() ?? json({ error: "approval_unavailable" }, 502);
    }
  }

  private approvalEventsEnabled(): boolean {
    return this.env.AUTO_APPROVAL_ENABLED === "true" && this.env.AUTO_APPROVAL_EVENTS_ENABLED === "true"
      && this.env.MANAGED_CHANNELS_ENABLED === "true";
  }

  private invalidateApprovalCheck(account: string) {
    this.approvalScans.delete(account);
    const key = account === PRIMARY_ACCOUNT_ID ? "primary_approval_checked" : "approval-check:" + account;
    this.ctx.storage.sql.exec("DELETE FROM service_events WHERE kind=?", key);
  }

  /** Revert to fast polling on subscription loss, a new credential, or an incomplete scan. */
  async resumeApprovalPolling(account?: string) {
    if (this.env.AUTO_APPROVAL_ENABLED !== "true" || this.isIsolated()) return;
    if (account) this.invalidateApprovalCheck(account);
    this.nextApprovalCheck = 0;
    await this.scheduleApprovalAlarm(Date.now() + 10_000);
  }

  private async readyApprovalAccounts() {
    if (!this.approvalEventsEnabled() || !this.env.MOBILE) return new Set<string>();
    const channels = this.env.MOBILE.getByName("channels");
    try {
      const accounts = await channels.approvalEventAccounts();
      if (!Array.isArray(accounts) || accounts.length > MAX_ACCOUNTS) return new Set<string>();
      return new Set(accounts);
    } catch {
      // Rolling upgrade: old channel objects only expose primary readiness.
      try { if (await channels.primaryApprovalSubscriptionReady() === true) return new Set([PRIMARY_ACCOUNT_ID]); }
      catch { /* An unreachable hub never qualifies for event-only scheduling. */ }
      return new Set<string>();
    }
  }

  /** Only the latest uninterrupted scan can establish coverage for this account. */
  private async trackApprovalScan<T extends Record<string, unknown>>(account: string,
                                                                     source: string,
                                                                     scan: () => Promise<T>,
                                                                     generation?: number): Promise<T> {
    const token = Symbol();
    this.approvalScans.set(account, token);
    let checkpoint = false;
    try {
      const result = await scan();
      if (this.approvalScans.get(account) !== token) return result;
      const reconciled = result.ok === true && result.reconciled === true && this.approvalEventsEnabled();
      const unavailable = source !== "approval_event" && account !== PRIMARY_ACCOUNT_ID && result.ok === false
        && result.unavailable === true && !this.gadgets.status(account).configured;
      if (reconciled || unavailable) {
        const checked = Date.now();
        if (account === PRIMARY_ACCOUNT_ID) this.record("primary_approval_checked", checked);
        else this.record("approval-check:" + account, {
          generation, checked, unavailable, accepted: Number(result.accepted_total ?? 0),
        });
        checkpoint = true;
      }
      return result;
    } finally {
      if (this.approvalScans.get(account) === token) {
        this.approvalScans.delete(account);
        if (!checkpoint) {
          if (source === "durable_object_alarm") this.invalidateApprovalCheck(account);
          else await this.resumeApprovalPolling(account);
        }
      }
    }
  }

  private async pollSecondary(row: AccountRow, source: string) {
    return this.trackApprovalScan(row.id, source, async () => {
      const resp = await this.forwardToAccount(row.id, new Request("https://internal/admin/internal-poll-approvals", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, accountLabel: row.label, accountId: row.id }),
      }), row.generation);
      const data = await resp.json<Record<string, unknown>>();
      if (!resp.ok || this.activeGeneration(row.id) !== row.generation) throw new Error("account_generation_conflict");
      return data;
    }, row.generation);
  }

  /** The notification selects the account only. The owning DO reads Sentinel and claims the decision. */
  async checkApprovalEvent(account = PRIMARY_ACCOUNT_ID): Promise<void> {
    if (!this.approvalEventsEnabled() || this.isIsolated()) return;
    this.ensurePrimaryAccountRow();
    const row = this.ctx.storage.sql.exec<AccountRow>(
      "SELECT * FROM muse_accounts WHERE id=? AND enabled=1 AND deleting=0", account,
    ).toArray()[0];
    if (!row) return;
    const result = account === PRIMARY_ACCOUNT_ID
      ? await this.pollLocal("approval_event", row.label)
      : await this.pollSecondary(row, "approval_event");
    if (result.ok !== true) throw new Error("approval_event_poll_failed");
  }

  private async pollLocal(source = "manual",
                          accountLabel?: string,
                          accountId?: string,
                          saveStatus = true) {
    if (this.env.AUTO_APPROVAL_ENABLED !== "true") {
      return { ok: true, enabled: false, source, pending: 0, approved: 0, held: 0, unknown: 0, accepted_total: this.localAcceptedCount() };
    }
    const isolated = this.isIsolated();
    const scan = () => this.scanApprovals(source, isolated, saveStatus, accountLabel, accountId);
    if (isolated || !this.approvalEventsEnabled()) return scan();
    return this.trackApprovalScan(PRIMARY_ACCOUNT_ID, source, scan);
  }

  private async scanApprovals(source: string,
                              isolated: boolean,
                              saveStatus: boolean,
                              accountLabel?: string,
                              accountId?: string) {
    const started = Date.now();
    const heldItems: HeldApproval[] = [];
    const statusKey = source === "approval_event" && !isolated ? "primary_approval_event" : "approval_poll";
    try {
      const rules = this.env.AUTO_APPROVAL_ALLOW_ALL === "true" ? "all" : parsePolicy(this.env.AUTO_APPROVAL_POLICY_JSON);
      const mobile = this.env.MANAGED_CHANNELS_ENABLED === "true" ? this.env.MOBILE : undefined;
      if (rules !== "all" && !rules.length && !mobile) throw new Error("empty_approval_policy");
      const account = isolated ? this.event<{ account?: string }>("isolated_account")?.account : PRIMARY_ACCOUNT_ID;
      let scanned = 0;
      let incomplete = false;
      const result = await this.useApprovalRpc(async (rpc, vm) => {
        const result = await pollApprovals(rpc, rules, {
          ...this.decisionAudit(),
          automaticMode: () => isolated
            ? this.env.CREDENTIALS.getByName(PRIMARY_ACCOUNT_ID).automaticApprovalMode()
            : this.automaticApprovalMode(),
          incomplete: () => { incomplete = true; },
          advance: (next) => {
            scanned++;
            this.record("approval_cursor", next);
          },
          ownsThread: async (thread, device) => {
            if (!mobile) return false;
            if (!account || !vm) { incomplete = true; return false; }
            try {
              const verified = await mobile.getByName("channels").ownsPrivateApproval(thread, { account, vm }, device);
              // A snapshot can arrive before the channel finishes recording the submitted turn.
              if (!verified) incomplete = true;
              return verified;
            } catch {
              incomplete = true;
              return false;
            }
          },
          held: (item) => { heldItems.push(item); },
        }, this.event<number>("approval_cursor") ?? 0);
        // Piggyback on the existing scheduled session. Anonymous reads can never start one.
        if (!isolated && this.env.MANAGED_CHANNELS_ENABLED !== "true" && source === "durable_object_alarm"
          && Date.now() - (this.channelSnapshot()?.at ?? 0) >= 60_000) {
          try { this.saveChannels(await inspectChannels(rpc)); } catch { /* Status sampling is independent of approval decisions. */ }
        }
        return result;
      });
      if (heldItems.length) {
        const now = Date.now();
        this.ctx.storage.sql.exec("DELETE FROM approval_notifications WHERE notified_at < ?", now - 7 * 24 * 3600 * 1000);
        const labelSuffix = accountLabel ? `\n账号：${accountLabel}` : "";
        this.ctx.storage.sql.exec("DELETE FROM alert_retries WHERE expires<=?", now);
        const commandAccount = isolated ? accountId ?? account : PRIMARY_ACCOUNT_ID;
        for (const item of heldItems) {
          const inserted = this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO approval_notifications VALUES (?,?) RETURNING id", item.id, now,
          ).toArray().length === 1;
          const expires = new Date(item.expiresAt).toISOString();
          const command = commandAccount ? `\n授权成员可在私聊发送：/approve ${commandAccount} ${item.id}` : "";
          const pushId = isolated && commandAccount ? `approval:${commandAccount}:${item.id}` : `approval-${item.id}`;
          await this.pushAlert(pushId,
            `⚠️ Muse 有待人工确认的外网访问审批${labelSuffix}\n目标：${item.method} ${item.host}:${item.port} (${item.scheme})\n到期时间：${expires}，未匹配自动放行规则。可在管理界面放行一次。${command}`, inserted, item.expiresAt);
        }
      }
      await this.checkCookieExpiryAlert(accountLabel);
      const status = {
        ok: true,
        enabled: true,
        source,
        started_at: started,
        completed_at: Date.now(),
        ...result,
        reconciled: !incomplete && result.unknown === 0 && scanned === result.pending && !this.hasAlertRetries(),
        accepted_total: this.localAcceptedCount(),
      };
      if (saveStatus) this.record(statusKey, status);
      return status;
    } catch (error) {
      const rpcStatus = error instanceof Error ? /^rpc_http_([45]\d\d)$/.exec(error.message) : null;
      await this.checkCookieExpiryAlert(accountLabel);
      const status = {
        ok: false,
        enabled: true,
        source,
        started_at: started,
        completed_at: Date.now(),
        error: "approval_poll_failed",
        ...(rpcStatus && { rpc_status: Number(rpcStatus[1]) }),
        accepted_total: this.localAcceptedCount(),
      };
      if (saveStatus) this.record(statusKey, status);
      return status;
    }
  }

  /** Only back off a complete automatic outage. A fresh alert or an uncovered healthy
   * account still needs the normal cadence. Persist with the existing poll snapshot. */
  private approvalSchedule(source: string, polled: number, succeeded: number, deadline: number) {
    if (source !== "durable_object_alarm") return {};
    const override = (this.env as Env & { AUTO_APPROVAL_POLL_MS?: string }).AUTO_APPROVAL_POLL_MS;
    let interval = this.approvalPollIntervalMs();
    if (!override && !polled) interval = 120_000;
    let streak = 0;
    if (!override && polled && !succeeded && !this.hasAlertRetries()) {
      const prior = this.event<{ failure_streak?: number }>("approval_poll");
      streak = Math.min(3, (prior?.failure_streak ?? 0) + 1);
      interval *= 2 ** (streak - 1);
    }
    this.nextApprovalCheck = Math.min(deadline, Date.now() + interval);
    return streak ? { failure_streak: streak } : {};
  }

  async poll(source = "manual") {
    if (this.env.AUTO_APPROVAL_ENABLED !== "true") return { ok: true, enabled: false };
    if (this.isIsolated()) return this.pollLocal(source);
    const started = Date.now();
    this.ensurePrimaryAccountRow();
    const automatic = source === "durable_object_alarm";
    const primaryCheck = automatic ? this.event<number>("primary_approval_checked") : null;
    const hasCheckpoint = primaryCheck && primaryCheck + APPROVAL_RECONCILE_MS > started
      || automatic && this.ctx.storage.sql.exec(
        `SELECT 1 FROM service_events WHERE kind GLOB 'approval-check:*'
          AND json_extract(value,'$.unavailable')=0 AND json_extract(value,'$.checked')>? LIMIT 1`,
        started - APPROVAL_RECONCILE_MS,
      ).toArray().length > 0;
    const ready = hasCheckpoint ? await this.readyApprovalAccounts() : new Set<string>();
    const enabledAccounts = this.ctx.storage.sql.exec<AccountRow>(
      "SELECT * FROM muse_accounts WHERE enabled=1 AND deleting=0 ORDER BY created_at,id",
    ).toArray();
    const covered: string[] = [], unavailable: string[] = [];
    let accepted = 0;
    let deadline = Infinity;
    const accountsToPoll = enabledAccounts.filter(row => {
      if (!automatic || this.approvalScans.has(row.id)) return true;
      const primary = row.id === PRIMARY_ACCOUNT_ID;
      const prior = primary ? null : this.event<ApprovalCheckpoint>("approval-check:" + row.id);
      if (!primary && prior?.generation !== row.generation) return true;
      // Read again after the hub RPC to honor concurrent invalidation.
      const checked = primary ? this.event<number>("primary_approval_checked") : prior?.checked;
      if (!checked || checked + APPROVAL_RECONCILE_MS <= Date.now()) return true;
      if (prior?.unavailable && !this.gadgets.status(row.id).configured) unavailable.push(row.id);
      else if (ready.has(row.id) && !prior?.unavailable) covered.push(row.id);
      else return true;
      deadline = Math.min(deadline, checked + APPROVAL_RECONCILE_MS);
      accepted += primary ? this.localAcceptedCount() : prior!.accepted;
      return false;
    });
    const primaryViaEvents = covered.includes(PRIMARY_ACCOUNT_ID);
    if (enabledAccounts.length === 1 && accountsToPoll[0]?.id === PRIMARY_ACCOUNT_ID) {
      const local = await this.pollLocal(source, undefined, undefined, false);
      const status = { ...local, accounts_polled: 1, accounts_ok: local.ok ? 1 : 0,
        ...this.approvalSchedule(source, 1, local.ok ? 1 : 0, deadline) };
      this.record("approval_poll", status);
      return status;
    }

    const perAccount = await Promise.all(
      accountsToPoll.map(async (row) => {
        try {
          let payload: Record<string, unknown>;
          if (row.id === PRIMARY_ACCOUNT_ID) {
            payload = await this.pollLocal(source, row.label, undefined, false);
          } else {
            payload = await this.pollSecondary(row, source);
          }
          return {
            id: row.id,
            label: row.label,
            ok: Boolean(payload.ok),
            pending: Number(payload.pending ?? 0),
            approved: Number(payload.approved ?? 0),
            held: Number(payload.held ?? 0),
            unknown: Number(payload.unknown ?? 0),
            accepted_total: Number(payload.accepted_total ?? 0),
            ...(payload.error ? { error: String(payload.error) } : {}),
            ...(typeof payload.rpc_status === "number" && { rpc_status: payload.rpc_status }),
          };
        } catch {
          return {
            id: row.id,
            label: row.label,
            ok: false,
            pending: 0,
            approved: 0,
            held: 0,
            unknown: 0,
            accepted_total: 0,
            error: "approval_poll_failed",
          };
        }
      }),
    );

    const accountsOk = perAccount.filter((a) => a.ok).length;
    const summary = {
      ok: !unavailable.length && accountsOk === perAccount.length,
      enabled: true,
      source,
      started_at: started,
      completed_at: Date.now(),
      pending: perAccount.reduce((sum, a) => sum + a.pending, 0),
      approved: perAccount.reduce((sum, a) => sum + a.approved, 0),
      held: perAccount.reduce((sum, a) => sum + a.held, 0),
      unknown: perAccount.reduce((sum, a) => sum + a.unknown, 0),
      accounts_polled: perAccount.length,
      accounts_ok: accountsOk,
      ...this.approvalSchedule(source, perAccount.length, accountsOk, deadline),
      total_accepted: perAccount.reduce((sum, a) => sum + a.accepted_total, accepted),
      ...(covered.length ? { event_accounts: covered } : {}),
      ...(unavailable.length ? { unavailable_accounts: unavailable } : {}),
      ...(primaryViaEvents ? { primary_via_events: true } : {}),
      per_account: perAccount,
    };
    this.record("approval_poll", summary);
    return summary;
  }

  async alarm() {
    if (this.isIsolated()) return;
    if (this.env.AUTO_APPROVAL_ENABLED !== "true") return;
    this.nextApprovalCheck = 0;
    try { await this.poll("durable_object_alarm"); }
    finally {
      const next = this.nextApprovalCheck || Date.now() + this.approvalPollIntervalMs();
      await this.scheduleApprovalAlarm(next);
    }
  }
}
