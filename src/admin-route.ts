import { installAsset } from "./admin-install";
import { MANAGED_BOTS_PATH, botActionAllowed, managedBotRoute } from "./managed/bots";
import { WEIXIN_PAIRING_PATH } from "./managed/weixin-pairing";
import { AdminInputError, readAdminLogin } from "./admin-input";
import { adminLoginPage, adminPage } from "./admin-page";
import { adminSessionHash, adminSessionRedirect, adminSessionToken, newAdminSessionToken, type AdminSessions } from "./admin-session";
import { MANUAL_APPROVAL_ALLOW, MANUAL_APPROVAL_LIST } from "./approval-policy";
import { managedPage } from "./managed/page";
import { chatKey } from "./openai-chat";
import { OPENCHAT_KEY_PATH, OPENCHAT_KEY_REVEAL_PATH } from "./openchat-keys";
import { authorized, json, matchesKey, validAdminKey, type RelayKeyBindings } from "./http";

export function isAdminRoute(path: string) {
  return path === "/admin" || path.startsWith("/admin/") || path === "/channel-health" || path === "/cookie-health";
}

export async function handleAdminRoute(request: Request, env: Env & RelayKeyBindings, dispatch: (request: Request) => Promise<Response>, sessions?: AdminSessions) {
  const url = new URL(request.url);
  const path = url.pathname;
  const key = env.MUSE_ADMIN_KEY ?? "";
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || !validAdminKey(key) || key === env.DEMO_KEY || key === env.MANAGED_DEMO_KEY) {
    return json({ error: "not_found" }, 404);
  }
  if (request.method === "GET") {
    const asset = installAsset(path);
    if (asset) return asset;
  }
  if (path === "/channel-health" || path === "/cookie-health") {
    if (request.method !== "GET") return json({ error: "not_found" }, 404);
    return dispatch(new Request(url, { method: "GET" }));
  }

  const token = adminSessionToken(request);
  const hash = token ? await adminSessionHash(token, key) : null;
  const signedIn = async () => Boolean(hash && sessions && await sessions.hasAdminSession(hash));
  if (path === OPENCHAT_KEY_PATH || path === OPENCHAT_KEY_REVEAL_PATH) {
    const methods = path === OPENCHAT_KEY_PATH ? ["GET", "POST", "DELETE"] : ["POST", "PUT"];
    if (!methods.includes(request.method) || !chatKey(env)) return json({ error: "not_found" }, 404);
    if (!await signedIn()) return json({ error: "unauthorized" }, 401);
    if (request.method !== "GET" && request.headers.get("Origin") !== url.origin) return json({ error: "origin_not_allowed" }, 403);
    const body = request.method === "PUT" ? request.body : undefined;
    return dispatch(new Request("https://internal" + path, { method: request.method, body,
      headers: body ? { "Content-Type": request.headers.get("Content-Type") ?? "" } : undefined }));
  }
  if (path === "/admin" && request.method === "GET") return await signedIn() ? managedPage(local, undefined, "accounts", Boolean(chatKey(env))) : adminPage(local);
  if (path === "/admin/login") {
    if (request.method === "GET") return await signedIn() ? adminSessionRedirect("/admin") : adminLoginPage();
    if (request.method !== "POST") return json({ error: "not_found" }, 404);
    if (request.headers.get("Origin") !== url.origin) return json({ error: "origin_not_allowed" }, 403);
    if (!sessions) return adminLoginPage("登录暂时不可用，请稍后再试。", 503);

    let password: string;
    try { password = await readAdminLogin(request); }
    catch (error) {
      return adminLoginPage("无法读取管理密钥，请重新输入。", error instanceof AdminInputError ? error.status : 400);
    }
    if (!(await matchesKey(password, key, 12))) return adminLoginPage("管理密钥不正确。", 401);
    const newToken = newAdminSessionToken();
    await sessions.startAdminSession(await adminSessionHash(newToken, key));
    if (hash) await sessions.endAdminSession(hash);
    return adminSessionRedirect("/admin", newToken);
  }

  const bot = managedBotRoute(path);
  if ((path === "/admin/managed" || (bot && !bot.action)) && request.method === "GET") {
    return await signedIn() ? managedPage(local, bot ?? undefined, "channels", Boolean(chatKey(env))) : adminSessionRedirect("/admin/login");
  }

  if (path === "/admin/logout" && request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin) return json({ error: "origin_not_allowed" }, 403);
    if (hash && sessions) await sessions.endAdminSession(hash);
    return adminSessionRedirect("/admin/login", "");
  }

  const allowed = (request.method === "GET" && path === MANAGED_BOTS_PATH)
    || (bot !== null && botActionAllowed(request.method, bot.channel, bot.action))
    || (request.method === "GET" && ["/admin/managed/status", "/admin/managed/probe", "/admin/managed/probe-native"].includes(path))
    || (request.method === "GET" && path === MANUAL_APPROVAL_LIST)
    || (request.method === "POST" && MANUAL_APPROVAL_ALLOW.test(path))
    || (request.method === "POST" && ["/admin/managed/probe", "/admin/managed/probe-native"].includes(path))
    || (request.method === "POST" && path === "/admin/managed/connectivity")
    || (request.method === "POST" && path === "/admin/managed/confirm-delivery")
    || (["GET", "POST"].includes(request.method) && path === "/admin/managed/outbox/adopt")
    || (request.method === "POST" && path === "/admin/managed/push")
    || (request.method === "POST" && ["/admin/managed/toggle", "/admin/managed/wake", "/admin/managed/reveal"].includes(path))
    || (request.method === "POST" && [WEIXIN_PAIRING_PATH, "/admin/managed/weixin", "/admin/managed/wecom"].includes(path))
    || (request.method === "POST" && ["/admin/gadget/probe", "/admin/renew", "/admin/approvals/poll", "/admin/probe-rpc"].includes(path))
    || (["GET", "POST"].includes(request.method) && path === "/admin/accounts")
    || request.method === "GET" && path === "/admin/channels"
    || request.method === "POST" && path === "/admin/current-cookie"
    || ["GET", "POST"].includes(request.method) && ["/admin/cookie", "/admin/gadget"].includes(path);
  if (!allowed) return json({ error: "not_found" }, 404);
  if (!(await authorized(request, key, 12)) && !(await signedIn())) return json({ error: "unauthorized" }, 401);
  if (request.method === "POST" && request.headers.get("Origin") !== url.origin) return json({ error: "origin_not_allowed" }, 403);
  const forwarded = new Request(request);
  forwarded.headers.delete("Authorization");
  forwarded.headers.delete("Cookie");
  return dispatch(forwarded);
}
