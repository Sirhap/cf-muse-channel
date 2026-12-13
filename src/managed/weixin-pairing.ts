import qrcode from "qrcode-generator";
import { json } from "../http";
import { boundedJson, string, trustedWeixinApiOrigin, WEIXIN_ORIGIN, type ChannelConfig } from "./protocol";

export const WEIXIN_PAIRING_PATH = "/admin/managed/weixin/qr";
const TTL = 5 * 60_000;

type Session = {
  id: string;
  expires: number;
  ticket: string;
  origin: string;
  baseline: string;
  needsCode?: boolean;
  confirmed?: { account: string; secret: string; sender: string; origin: string };
  polling?: boolean;
};

async function call(url: URL, init: RequestInit, timeout: number) {
  const headers = new Headers(init.headers);
  headers.set("iLink-App-Id", "bot");
  headers.set("iLink-App-ClientVersion", "132105");
  headers.set("X-WECHAT-UIN", btoa(String(crypto.getRandomValues(new Uint32Array(1))[0])));
  const result = await boundedJson(await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(timeout) }), 32_768);
  if ((result.ret !== undefined && result.ret !== 0) || (result.errcode !== undefined && result.errcode !== 0)) throw new Error("qr_upstream_failed");
  return result;
}

/** Keep transient tickets, PINs and unsaved credentials out of the browser and durable storage. */
export class WeixinPairing {
  private session?: Session;
  private starting = false;

  async handle(request: Request, current: () => ChannelConfig | null,
    save: (config: ChannelConfig, previous: ChannelConfig | null) => Promise<Response>): Promise<Response> {
    if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") return json({ error: "json_required" }, 400);
    let body: Record<string, unknown>;
    try { body = await boundedJson(new Response(request.body), 1024); }
    catch { return json({ error: "invalid_pairing_request" }, 400); }
    if (this.session && this.session.expires <= Date.now()) this.session = undefined;
    if (body.action === "start") {
      if (this.starting || this.session?.polling) return json({ error: "pairing_busy" }, 409);
      this.starting = true;
      const baseline = JSON.stringify(current());
      this.session = undefined;
      try {
        const response = await call(new URL("/ilink/bot/get_bot_qrcode?bot_type=3", WEIXIN_ORIGIN), {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ local_token_list: [] }),
        }, 12_000);
        const ticket = string(response.qrcode);
        const link = new URL(string(response.qrcode_img_content));
        if (!/^[\x21-\x7e]{1,512}$/.test(ticket) || link.origin !== "https://liteapp.weixin.qq.com"
            || link.username || link.password || !link.pathname.startsWith("/q/") || link.href.length > 1024) {
          throw new Error("invalid_qr");
        }
        const qr = qrcode(0, "M");
        qr.addData(link.href, "Byte");
        qr.make();
        const id = crypto.randomUUID();
        this.session = { id, ticket, origin: WEIXIN_ORIGIN, baseline, expires: Date.now() + TTL };
        return json({ id, image: qr.createDataURL(5, 20), status: "waiting" });
      } catch { return json({ error: "qr_unavailable" }, 502); }
      finally { this.starting = false; }
    }
    const session = this.session;
    if (!session || body.id !== session.id) return json({ error: "pairing_expired" }, 410);
    if (body.action === "cancel") {
      this.session = undefined;
      return json({ ok: true });
    }
    if (session.polling) return json({ error: "pairing_busy" }, 409);
    const previous = current();
    if (JSON.stringify(previous) !== session.baseline) {
      this.session = undefined;
      return json({ error: "pairing_configuration_changed" }, 409);
    }
    if (body.action === "apply") {
      if (!session.confirmed) return json({ error: "pairing_not_confirmed" }, 409);
      const { account, secret, sender, origin } = session.confirmed;
      if (previous && previous.account !== account) return json({ error: "bot_identity_immutable" }, 409);
      const config: ChannelConfig = previous ? { ...previous, secret, weixinApiOrigin: origin }
        : { account, secret, weixinApiOrigin: origin, enabled: false, allowedSenders: [sender] };
      session.polling = true;
      try {
        const result = await save(config, previous);
        if (result.ok && this.session === session) this.session = undefined;
        return result;
      } finally { session.polling = false; }
    }
    if (body.action !== "status") return json({ error: "invalid_pairing_request" }, 400);
    const confirmed = () => json({ status: "confirmed", account: session.confirmed!.account,
      replaces: Boolean(previous && previous.account !== session.confirmed!.account) });
    if (session.confirmed) return confirmed();
    const code = string(body.code);
    if (code && (!session.needsCode || !/^\d{4,8}$/.test(code))) return json({ error: "invalid_pairing_code" }, 400);
    if (session.needsCode && !code) return json({ status: "verify_code" });
    const statusUrl = new URL("/ilink/bot/get_qrcode_status", session.origin);
    statusUrl.searchParams.set("qrcode", session.ticket);
    if (code) statusUrl.searchParams.set("verify_code", code);
    session.polling = true;
    try {
      const result = await call(statusUrl, { method: "GET" }, 35_000);
      if (this.session !== session || session.expires <= Date.now()) return json({ error: "pairing_expired" }, 410);
      const status = string(result.status);
      if (status.includes("need_verifycode")) {
        session.needsCode = true;
        return json({ status: "verify_code" });
      }
      session.needsCode = false;
      if (status === "scaned_but_redirect") {
        const origin = trustedWeixinApiOrigin(result.redirect_host);
        if (origin) { session.origin = origin; return json({ status: "scanned" }); }
      }
      if (status === "confirmed") {
        const account = string(result.ilink_bot_id);
        const sender = string(result.ilink_user_id);
        const secret = string(result.bot_token);
        const origin = result.baseurl === undefined || result.baseurl === "" ? session.origin : trustedWeixinApiOrigin(result.baseurl);
        if (/^[\x21-\x7e]{1,512}$/.test(account) && /^[\x21-\x7e]{1,512}$/.test(sender)
            && /^[\x21-\x7e]{1,16384}$/.test(secret) && origin) {
          session.confirmed = { account, sender, secret, origin };
          session.ticket = "";
          return confirmed();
        }
      }
      if (status === "wait" || status === "scaned") return json({ status: status === "wait" ? "waiting" : "scanned" });
      this.session = undefined;
      return json({ status: status === "expired" || status === "verify_code_blocked" ? "expired"
        : status === "binded_redirect" ? "already_bound" : "unsupported" });
    } catch {
      return json({ status: session.needsCode ? "verify_code" : "retry" });
    } finally { session.polling = false; }
  }
}
