import { assertPlatformSuccess, failureCode, object, string, wecomMessage, weixinCall, weixinMessages,
  type ChannelConfig, type Incoming } from "./protocol";

export interface Health { connected: boolean; last_ok: number | null; error: string | null; }
type Frame = Record<string, unknown>;

/** One authenticated connection owns its own ACK map, even when several bots share an isolate. */
export class WecomLink {
  private socket?: WebSocket;
  private starting?: Promise<void>;
  private upgrade?: AbortController;
  private ready = false;
  private epoch = 0;
  private responses = new Map<string, { resolve: (response: Frame) => void; reject: () => void }>();

  constructor(private receive: (frame: Frame, config: ChannelConfig) => void,
              private disconnected: (code: string) => void) {}

  get connected() { return this.ready && this.socket?.readyState === WebSocket.OPEN; }

  async ensure(config: ChannelConfig) {
    if (this.connected) return;
    if (this.starting) return this.starting;
    const epoch = this.epoch;
    const attempt = this.connect(config, epoch);
    this.starting = attempt;
    try { await attempt; }
    catch (error) {
      if (epoch === this.epoch) this.close();
      throw error;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }

  private async connect(config: ChannelConfig, epoch: number) {
    const controller = new AbortController();
    this.upgrade = controller;
    const timeout = setTimeout(() => controller.abort(), 15000);
    let result: Response;
    try {
      result = await fetch("https://openws.work.weixin.qq.com", {
        headers: { Upgrade: "websocket" }, redirect: "manual", signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
      if (this.upgrade === controller) this.upgrade = undefined;
    }
    const socket = result.webSocket;
    if (result.status !== 101 || !socket) {
      await result.body?.cancel();
      throw new Error("wecom_upgrade_failed_" + result.status);
    }
    if (epoch !== this.epoch) {
      socket.accept(); socket.close(1000, "configuration changed");
      throw new Error("configuration_changed");
    }
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string" || event.data.length > 1024 * 1024) return;
      try {
        const frame = object(JSON.parse(event.data));
        const pending = this.responses.get(string(object(frame.headers).req_id));
        if (pending) pending.resolve(frame);
        else this.receive(frame, config);
      } catch { this.disconnected("invalid_gateway_frame"); }
    });
    const disconnected = (event: Event) => {
      if (this.socket !== socket) return;
      this.close();
      this.disconnected(event instanceof CloseEvent ? "gateway_closed_" + event.code : "gateway_disconnected");
    };
    socket.addEventListener("close", disconnected);
    socket.addEventListener("error", disconnected);
    socket.accept();
    assertPlatformSuccess(await this.frame({ cmd: "aibot_subscribe", headers: { req_id: crypto.randomUUID() },
      body: { bot_id: config.account, secret: config.secret } }));
    if (this.socket !== socket) throw new Error("configuration_changed");
    this.ready = true;
  }

  close() {
    this.epoch++;
    this.upgrade?.abort();
    const socket = this.socket;
    this.socket = undefined;
    this.starting = undefined;
    this.ready = false;
    for (const pending of this.responses.values()) pending.reject();
    this.responses.clear();
    try { socket?.close(1000, "reconnect"); } catch { /* Already closed. */ }
  }

  frame(value: Frame): Promise<Frame> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("wecom_not_connected"));
    const id = string(object(value.headers).req_id);
    if (!id || this.responses.has(id)) return Promise.reject(new Error("invalid_gateway_request"));
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { this.responses.delete(id); reject(new Error("platform_response_unknown")); }, 12000);
      this.responses.set(id, {
        resolve: (result) => { clearTimeout(timeout); this.responses.delete(id); resolve(result); },
        reject: () => { clearTimeout(timeout); this.responses.delete(id); reject(new Error("platform_connection_lost")); },
      });
      try { socket.send(JSON.stringify(value)); }
      catch { clearTimeout(timeout); this.responses.delete(id); reject(new Error("platform_send_unknown")); }
    });
  }
}

/** Process each iLink batch before advancing. A failed commit reuses the previous cursor. */
export async function receiveWeixin(config: ChannelConfig, cursor: string, signal: AbortSignal,
  commit: (messages: Incoming[], previous: string, next: string) => boolean | Promise<boolean>) {
  const deadline = Date.now() + 120_000;
  // A shared alarm can start four additional polls plus the primary one.
  // Bound even fast replies/timeouts to 40 fetches, leaving headroom on Workers Free.
  for (let requests = 0; requests < 8 && !signal.aborted && Date.now() < deadline; requests++) {
    const started = Date.now();
    let data;
    try {
      data = await weixinCall("getupdates", config, {
        get_updates_buf: cursor, base_info: { channel_version: "2.4.9", bot_agent: "Muse/1.0" },
      }, 45_000, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) continue;
      throw error;
    }
    if (signal.aborted) return;
    const messages = weixinMessages(data, config);
    const next = typeof data.get_updates_buf === "string" ? data.get_updates_buf : cursor;
    if (!await commit(messages, cursor, next)) return;
    cursor = next;
    if (!messages.length && !signal.aborted && Date.now() - started < 500) {
      // A replacement config wakes in 100 ms. Do not keep the old poll alive across that wake.
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, 500);
        signal.addEventListener("abort", done);
      });
    }
  }
}

/** Additional bots share only the long-lived transports. Credentials are never persisted here. */
export class BotGateway {
  readonly health: Health = { connected: false, last_ok: null, error: null };
  private wecom?: WecomLink;
  private poll?: AbortController;
  private checking = false;
  private retryAt = 0;
  private stopped = false;

  constructor(readonly revision: number, readonly channel: "weixin" | "wecom",
    private config: ChannelConfig, private cursor: string,
    private accept: (messages: Incoming[], cursor?: string, next?: string) => Promise<boolean>,
    private background: (operation: Promise<void>) => void, private wake: (delay: number) => Promise<void>) {
    if (channel === "wecom") this.wecom = new WecomLink(frame => {
      const message = wecomMessage(frame, config);
      if (message) this.background(this.accept([message]).then(accepted => {
        if (!accepted) this.close();
      }).catch(() => this.failed("bot_ingress_failed")));
    }, code => this.background(this.failed(code)));
  }

  private healthy() {
    this.health.connected = true;
    this.health.last_ok = Date.now();
    this.health.error = null;
    this.retryAt = 0;
  }

  private async failed(code: string) {
    if (this.stopped) return;
    this.health.connected = false;
    this.health.error = code;
    this.retryAt = Date.now() + 5000;
    await this.wake(5000);
  }

  /** Only a new long poll or WebSocket upgrade consumes a connection start. */
  get needsStart() {
    return !this.stopped && Date.now() >= this.retryAt && !this.poll && !this.checking && !this.wecom?.connected;
  }

  tick() {
    if (this.stopped) return;
    if (Date.now() < this.retryAt) {
      this.background(this.wake(this.retryAt - Date.now()));
      return;
    }
    if (this.wecom) {
      if (!this.checking && (!this.wecom.connected || Date.now() - (this.health.last_ok ?? 0) >= 25_000)) {
        this.checking = true;
        this.background(this.heartbeat().catch(error => {
          this.wecom?.close();
          return this.failed(failureCode(error));
        }).finally(() => { this.checking = false; }));
      }
    } else if (!this.poll) {
      const controller = new AbortController();
      this.poll = controller;
      this.background(receiveWeixin(this.config, this.cursor, controller.signal, async (messages, previous, next) => {
        if (messages.length || previous !== next) {
          if (!await this.accept(messages, previous, next)) { this.close(); return false; }
        }
        this.cursor = next;
        this.healthy();
        return true;
      }).then(async () => {
        if (!this.stopped) await this.wake(50);
      }).catch(error => this.failed(failureCode(error))).finally(() => { this.poll = undefined; }));
    }
  }

  private async heartbeat() {
    const link = this.wecom!;
    await link.ensure(this.config);
    assertPlatformSuccess(await link.frame({ cmd: "ping", headers: { req_id: crypto.randomUUID() } }));
    this.healthy();
  }

  async ensure() {
    if (this.stopped || !this.wecom || Date.now() < this.retryAt) throw new Error("wecom_not_connected");
    await this.wecom.ensure(this.config);
  }

  frame(value: Frame) {
    if (!this.wecom?.connected || this.stopped) throw new Error("wecom_not_connected");
    return this.wecom.frame(value);
  }

  close() {
    this.stopped = true;
    this.poll?.abort();
    this.wecom?.close();
  }
}
