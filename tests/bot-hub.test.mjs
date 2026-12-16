import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, Response, WebSocketPair } from "miniflare";

const origin = "https://fixture.invalid";
const admin = "fixture-admin-test-credentials";
const wx = "weixin-00000000-0000-0000-0000-000000000100";
const wc = "wecom-00000000-0000-0000-0000-000000000101";
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], write: false, bundle: true, platform: "neutral", format: "esm",
  target: "es2022", external: ["cloudflare:workers"],
});

async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail("Expected gateway state was not reached");
}

test("one host restores two independent bot gateways and resumes the saved cursor without re-sending", { timeout: 30000 }, async () => {
  const folder = await mkdtemp(join(tmpdir(), "muse-gateways-"));
  const sent = [], cursors = [], subscriptions = [], sockets = [];
  const runtime = () => new Miniflare({
    modules: true, script: outputFiles[0].text, cf: false, compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"], durableObjectsPersist: folder,
    bindings: { MANAGED_CHANNELS_ENABLED: "true", MUSE_ADMIN_KEY: admin },
    durableObjects: { CREDENTIALS: { className: "MuseCredentials", useSQLite: true },
      MOBILE: { className: "ManagedChannels", useSQLite: true } },
    outboundService: async request => {
      const url = new URL(request.url);
      if (url.hostname === "openws.work.weixin.qq.com") {
        const [client, peer] = Object.values(new WebSocketPair());
        sockets.push(peer);
        peer.accept();
        peer.addEventListener("message", event => {
          const { cmd, headers, body } = JSON.parse(event.data);
          if (cmd === "aibot_subscribe") subscriptions.push(body.bot_id);
          if (cmd === "aibot_send_msg") sent.push(["wc", body.chatid, body.markdown.content]);
          peer.send(JSON.stringify({ headers, errcode: 0 }));
        });
        return new Response(null, { status: 101, webSocket: client });
      }
      assert.equal(url.hostname, "ilinkai.weixin.qq.com");
      const body = await request.json();
      if (url.pathname.endsWith("/sendmessage")) {
        sent.push(["wx", body.msg.to_user_id, body.msg.item_list[0].text_item.text]);
        return Response.json({ ret: 0 });
      }
      assert.ok(url.pathname.endsWith("/getupdates"));
      cursors.push(body.get_updates_buf);
      return Response.json({ ret: 0, get_updates_buf: "next", msgs: body.get_updates_buf ? [] : [{
        message_id: "same", from_user_id: "alice", context_token: "ctx", item_list: [{ type: 1, text_item: { text: "/ping" } }],
      }] });
    },
  });
  let mf = runtime();
  const call = async (slot, action, body) => {
    const path = "/admin/managed/" + (slot ? "bots/" + slot + "/" : "") + action;
    const response = await mf.dispatchFetch(origin + path, {
      method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + admin, Origin: origin, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const ready = async slot => (await call(slot, "status")).channels[slot.split("-")[0]].connected;
  const ping = (msgid = "same") => sockets.at(-1).send(JSON.stringify({ cmd: "aibot_msg_callback", headers: { req_id: "incoming" },
    body: { msgid, from: { userid: "bob" }, msgtype: "text", text: { content: "/ping" } } }));
  try {
    await call(wx, "weixin", { enabled: true, account: "wechat", secret: "fixture-wx", allowedSenders: ["alice"] });
    await call(wc, "wecom", { enabled: true, account: "enterprise", secret: "fixture-wc", allowedSenders: ["bob"] });
    await until(async () => await ready(wc) && await ready(wx));
    ping();
    await until(() => sent.length >= 2);
    assert.deepEqual(sent.sort(), [["wc", "bob", "pong · CF 网关运行中"], ["wx", "alice", "pong · CF 网关运行中"]]);
    for (const id of [wx, wc]) {
      const state = await call(id, "status");
      assert.equal(state.recent.length, 1);
      assert.equal(state.recent[0].message_id, "same");
      assert.ok(!JSON.stringify(state).includes("fixture-"));
    }
    const hub = await call(null, "status");
    assert.deepEqual(hub.recent, []);
    assert.ok(hub.next_alarm_at);
    await mf.dispose();
    const count = cursors.length;
    mf = runtime();
    await call(null, "wake", {});
    await until(() => subscriptions.length >= 2 && cursors.length > count);
    assert.equal(cursors[count], "next");
    await until(() => ready(wc));
    ping();
    await delay(200);
    assert.equal(sent.length, 2);
    await call(wc, "toggle", { channel: "wecom", enabled: false });
    await call(wx, "toggle", { channel: "weixin", enabled: false });
    await until(() => sockets.at(-1).readyState !== 1);
    assert.equal((await call(wc, "status")).channels.wecom.enabled, false);
    await mf.dispose();

    // Paused registrations survive eviction and a manual wake without starting any transport.
    const paused = [subscriptions.length, cursors.length];
    mf = runtime();
    await call(null, "wake", {});
    await delay(350);
    assert.deepEqual([subscriptions.length, cursors.length], paused);
    await call(wc, "toggle", { channel: "wecom", enabled: true });
    await until(() => ready(wc));
    assert.equal(subscriptions.length, paused[0] + 1);
    assert.equal(cursors.length, paused[1]);
    ping("after-resume");
    await until(() => sent.length >= 3);
    assert.deepEqual(sent[2], ["wc", "bob", "pong · CF 网关运行中"]);
    await call(wx, "toggle", { channel: "weixin", enabled: true });
    await until(() => ready(wx));
    assert.equal(cursors[paused[1]], "next");
    assert.equal(sent.length, 3);
  } finally {
    for (const peer of sockets) if (peer.readyState === 1) peer.close();
    await mf.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

// Drive one alarm at a time to exercise fast hosts that can exhaust an invocation's fetch budget.
test("busy WeChat slots rotate fairly and reload durable cursors on uncertain commits", async t => {
  const bundle = await build({
    entryPoints: ["src/managed/bot-hub.ts"], bundle: true, write: false, format: "esm", platform: "neutral",
  });
  const { BotHub } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
  const bots = Array.from({ length: 10 }, (_, index) => ({
    channel: "weixin", slot: wx.slice(0, -1) + index, account: "fixture-" + index,
  }));
  const config = bot => ({ enabled: true, account: bot.account, secret: "fixture", allowedSenders: ["alice"] });
  const pending = [], alarms = [], requests = [];
  const committed = new Map(bots.map(bot => [bot.slot, bot.account + ":0"]));
  const metadata = new Map();
  const store = {
    set: (key, value) => metadata.set(key, value), get: key => metadata.get(key),
    sql: { exec: () => ({ toArray: () => [] }) },
  };
  let rejectOnce = true, restores = 0;
  const mobile = { getByName: slot => ({
    async receiveBotBatch(revision, messages, before, next) {
      if (before !== committed.get(slot) || messages[0].account !== bots.find(bot => bot.slot === slot).account) return false;
      if (rejectOnce && slot === bots[1].slot && next.endsWith(":8")) { rejectOnce = false; return false; }
      committed.set(slot, next);
      if (slot === bots[0].slot && next.endsWith(":8")) throw new Error("lost ACK after commit");
      return true;
    },
    async syncBotGateway() {
      restores++;
      hub.install(slot, 1, config(bots.find(bot => bot.slot === slot)), committed.get(slot));
    },
  }) };
  const hub = new BotHub(store, mobile, () => bots, work => pending.push(work), async delay => { alarms.push(delay); });
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const cursor = JSON.parse(init.body).get_updates_buf;
    requests.push(cursor);
    const [account, n] = cursor.split(":");
    return Response.json({ ret: 0, get_updates_buf: account + ":" + (Number(n) + 1),
      msgs: [{ message_id: cursor, from_user_id: "alice", item_list: [{ type: 1, text_item: { text: "/ping" } }] }] });
  });
  for (const bot of bots) hub.install(bot.slot, 1, config(bot), committed.get(bot.slot));
  for (let i = 0; i < 6; i++) {
    const start = requests.length, before = restores;
    hub.tick();
    await Promise.all(pending.splice(0));
    const wave = requests.slice(start);
    assert.equal(wave.length + 8 * (restores - before), 32);
    assert.ok(alarms.some(ms => ms <= 100));
    alarms.length = 0;
    if (i === 2) assert.equal(new Set(requests.map(value => value.split(":")[0])).size, bots.length);
  }
  assert.equal(restores, 2);
  assert.deepEqual(requests.filter(value => value.startsWith("fixture-0:")), Array.from({ length: 16 }, (_, i) => "fixture-0:" + i));
  assert.deepEqual(requests.filter(value => value.startsWith("fixture-1:")).slice(7, 10), ["fixture-1:7", "fixture-1:7", "fixture-1:8"]);
  assert.equal(committed.get(bots[1].slot), "fixture-1:15");
});
