import { RECEIVER_CRON, scheduledReceiver } from "./managed/idle";
import { BOT_SCOPE_HEADER, MANAGED_BOTS_PATH, managedBotRoute } from "./managed/bots";
import { handleAdminRoute, isAdminRoute } from "./admin-route";
import type { AdminSessions } from "./admin-session";
import { authorized, json, relayKeyForHost, type RelayKeyBindings } from "./http";
import { OPENCHAT_MEDIA_CONTENT, OPENCHAT_MEDIA_PAGE, openChatVideoPage, verifyVideoAccess, videoAccessToken, videoUnavailable } from "./openchat-media-links";
import { CHAT_COMPLETIONS, CHAT_MODELS, chatKey, routeOpenAiChat } from "./openai-chat";
import { MUSE_WEB_COOKIE_ONLY } from "./muse-web-native";
export { ManagedChannels } from "./managed/runtime";
export { MuseCredentials } from "./credentials";
export { MuseWebNative, MuseWebNativeState } from "./muse-web-native";

const INTERNAL_HEADERS = [
  BOT_SCOPE_HEADER, MUSE_WEB_COOKIE_ONLY, "X-Muse-Internal-Isolated", "X-Muse-Internal-Account", "X-Muse-Internal-Generation",
];

const MUSE_ORIGIN = "https://muse.ai";
const GATEWAY_ORIGIN = "https://hatch.metaaivm.com";
const ALARM_WATCHDOG_CRON = "*/5 * * * *";

async function networkProbe(): Promise<Response> {
  const checks = await Promise.all(
    [MUSE_ORIGIN, "https://api.muse.ai", GATEWAY_ORIGIN].map(async (origin) => {
      try {
        const response = await fetch(`${origin}/`, {
          redirect: "manual", signal: AbortSignal.timeout(10_000),
        });
        await response.body?.cancel();
        return { host: new URL(origin).hostname, response_received: true, status: response.status };
      } catch {
        return { host: new URL(origin).hostname, response_received: false, error: "network_failed" };
      }
    }),
  );
  const ok = checks.every((check) => check.response_received && check.status !== undefined
    && check.status !== 403 && check.status !== 407 && check.status < 500);
  return json({ ok, stage: "network", location: "worker_runtime", checks,
    note: "HTTP response received does not prove Cookie authentication or Noise RPC works." }, ok ? 200 : 502);
}

/** Require credentials for account operations; the public view only reads a sanitized snapshot. */
export async function handleRequest(request: Request, env: Env & RelayKeyBindings,
  dispatch: (request: Request) => Promise<Response>, sessions?: AdminSessions): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") {
    return json({ ok: true, service: "cf-muse-channel", version: "1.0.0" });
  }
  if (url.search) return json({ error: "query_parameters_not_supported" }, 400);
  // Only trusted DO-to-DO calls may set an account generation or bot scope.
  if (INTERNAL_HEADERS.some((name) => request.headers.has(name))) {
    request = new Request(request);
    for (const name of INTERNAL_HEADERS) request.headers.delete(name);
  }
  if (isAdminRoute(url.pathname)) {
    try { return await handleAdminRoute(request, env, dispatch, sessions); }
    catch { return json({ error: "credential_service_unavailable" }, 503); }
  }
  if (!(await authorized(request, relayKeyForHost(env, url.hostname)))) return json({ error: "unauthorized" }, 401);
  if (url.pathname === "/probe/network" && request.method === "POST") return networkProbe();
  if (url.pathname === "/ws" && request.method === "GET"
      && request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return json({ error: "websocket_upgrade_required" }, 426);
  }
  const allowed = (request.method === "POST" && ["/probe/cookie", "/credentials/refresh", "/approvals/poll", "/probe/worker-rpc", "/managed/push"].includes(url.pathname))
    || (request.method === "GET" && ["/ws", "/credentials/status", "/approvals/status", "/renewal/scheduled-status"].includes(url.pathname));
  if (!allowed) return json({ error: "not_found" }, 404);
  return dispatchSafely(request, dispatch);
}

async function dispatchSafely(request: Request, dispatch: (request: Request) => Promise<Response>) {
  try {
    return await dispatch(request);
  } catch {
    return json({ ok: false, error: "credential_service_unavailable" }, 503);
  }
}

async function restoreAlarm(check: () => Promise<unknown>, failureEvent: string): Promise<void> {
  try { await check(); }
  catch { console.warn(JSON.stringify({ event: failureEvent })); }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const coordinator = env.CREDENTIALS.getByName("primary-account");
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname === OPENCHAT_MEDIA_PAGE || pathname === OPENCHAT_MEDIA_CONTENT) {
      const key = chatKey(env);
      if (request.method !== "GET" || url.search || !key) return Promise.resolve(videoUnavailable());
      if (pathname === OPENCHAT_MEDIA_PAGE) return Promise.resolve(openChatVideoPage());
      const token = videoAccessToken(request);
      return verifyVideoAccess(token, key).then((id) => id ? coordinator.fetch(
        new Request("https://internal" + OPENCHAT_MEDIA_CONTENT, { headers: { Authorization: "Bearer " + token } }),
      ) : videoUnavailable()).catch(() => videoUnavailable());
    }
    if (pathname === CHAT_MODELS || pathname === CHAT_COMPLETIONS) {
      return routeOpenAiChat(request, env, (internal) => coordinator.fetch(internal));
    }
    return handleRequest(request, env, async (forwarded) => {
      const url = new URL(forwarded.url);
      const path = url.pathname;
      if (path === MANAGED_BOTS_PATH) {
        return json({ bots: await env.MOBILE.getByName("channels").listManagedBots() });
      }
      const bot = managedBotRoute(path);
      if (bot) {
        const stub = env.MOBILE.getByName(bot.slot);
        // Same canonical path during a rolling deployment; scope is already
        // persisted on older active bot objects.
        url.pathname = "/admin/managed/" + bot.action;
        const scoped = new Request(url, forwarded);
        scoped.headers.set(BOT_SCOPE_HEADER, bot.slot);
        return stub.fetch(scoped);
      }
      if (path === "/admin/managed/probe-native") return env.MOBILE.getByName("native-verification").fetch(forwarded);
      const managed = path.startsWith("/admin/managed/") || path === "/managed/push" || env.MANAGED_CHANNELS_ENABLED === "true"
        && ["/channel-health", "/admin/channels"].includes(path);
      return managed ? env.MOBILE.getByName("channels").fetch(forwarded) : coordinator.fetch(forwarded);
    }, coordinator);
  },
  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    const receiving = event.cron === RECEIVER_CRON;
    if (receiving && Math.floor(event.scheduledTime / 60_000) % 5 !== 0) return scheduledReceiver(env);
    const restoreChannelAlarm = async () => {
      if (env.MANAGED_CHANNELS_ENABLED !== "true" || !env.MOBILE) return;
      const primary = env.MOBILE.getByName("channels");
      await restoreAlarm(async () => {
        // During rollout, fall back while an older primary object is still active.
        let bots;
        try { bots = await primary.ensurePrimaryAlarmAndListBots(); }
        catch {
          await restoreAlarm(() => primary.ensureAlarm(), "channel_alarm_watchdog_failed");
          bots = await primary.listManagedBots();
        }
        for (const bot of bots) {
          await restoreAlarm(() => env.MOBILE.getByName(bot.slot).ensureAlarm(), "managed_bot_alarm_watchdog_failed");
        }
      }, "managed_bot_list_watchdog_failed");
    };
    if (receiving || event.cron === ALARM_WATCHDOG_CRON) {
      const credentials = env.CREDENTIALS.getByName("primary-account");
      await Promise.all([
        restoreChannelAlarm(),
        receiving && scheduledReceiver(env),
        (async () => {
          let combined = false;
          try { combined = await credentials.renewDueGadgets(); }
          catch { console.warn(JSON.stringify({ event: "gadget_renewal_job_failed" })); }
          // During rollout, older coordinators do not perform the alarm check.
          if (!combined && env.AUTO_APPROVAL_ENABLED === "true") {
            await restoreAlarm(() => credentials.ensureAlarm(), "approval_alarm_watchdog_failed");
          }
        })(),
      ]);
      return;
    }
    try {
      const status = await env.CREDENTIALS.getByName("primary-account").scheduledRenewal(event.scheduledTime, event.cron);
      if (!status.ok) console.warn(JSON.stringify({ event: "cookie_refresh_failed", error: status.last_error }));
    } finally {
      await restoreChannelAlarm();
    }
  },
} satisfies ExportedHandler<Env>;
