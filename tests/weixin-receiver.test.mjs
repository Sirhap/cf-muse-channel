import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

const origin = "https://fixture.invalid";
const admin = "fixture-private-administrator";
const { outputFiles } = await build({
  entryPoints: ["src/index.ts"], write: false, bundle: true, platform: "neutral", format: "esm",
  target: "es2022", external: ["cloudflare:workers"],
});

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail("Expected receiver state not reached");
}

test("scheduled WeChat reception hands off at a committed cursor, handles duplicates and stops on pause", { timeout: 15000 }, async () => {
  const sent = [], polls = [];
  const mf = new Miniflare({
    modules: true, script: outputFiles[0].text, cf: false, compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    bindings: { MANAGED_CHANNELS_ENABLED: "true", MUSE_ADMIN_KEY: admin, WEIXIN_WORKER_RECEIVER: "true" },
    durableObjects: { CREDENTIALS: { className: "MuseCredentials", useSQLite: true },
      MOBILE: { className: "ManagedChannels", useSQLite: true } },
    outboundService: async request => {
      const body = await request.json();
      if (request.url.endsWith("/sendmessage")) {
        sent.push(body.msg.to_user_id);
        return Response.json({ ret: 0 });
      }
      assert.ok(request.url.endsWith("/getupdates"));
      return new Promise(resolve => polls.push({ cursor: body.get_updates_buf, reply: (next, sender = "alice") =>
        resolve(Response.json({ ret: 0, get_updates_buf: next, msgs: [{
          message_id: sender, from_user_id: sender, context_token: "ctx",
          item_list: [{ type: 1, text_item: { text: "/ping" } }],
        }] })) }));
    },
  });
  const call = async (action, body) => {
    const response = await mf.dispatchFetch(origin + "/admin/managed/" + action, {
      method: body ? "POST" : "GET", headers: { Authorization: "Bearer " + admin, Origin: origin, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    assert.equal(response.status, 200, action);
    return response.json();
  };
  try {
    const worker = await mf.getWorker();
    const schedule = () => worker.scheduled({ cron: "* * * * *" });
    assert.equal((await mf.dispatchFetch(origin + "/internal/weixin/receiver", {
      headers: { Upgrade: "websocket" },
    })).status, 401);
    await call("weixin", { enabled: true, account: "wechat", secret: "fixture-wx", allowedSenders: ["alice"] });
    await until(() => polls.length === 1);
    const first = schedule();
    await until(() => polls.length === 2);
    assert.equal((await call("status")).weixin_receiver, "worker");
    polls[0].reply("stale");
    const second = schedule();
    await delay(150);
    assert.equal(polls.length, 2);
    polls[1].reply("first");
    await until(() => sent.length === 1 && polls.length === 3);
    assert.equal(polls[2].cursor, "first");
    polls[2].reply("second");
    await until(() => polls.length === 4);
    polls[3].reply("third", "outsider");
    await until(() => polls.length === 5);
    assert.equal(polls[4].cursor, "third");
    await call("toggle", { channel: "weixin", enabled: false });
    polls[4].reply("late");
    await Promise.all([first, second]);
    await call("toggle", { channel: "weixin", enabled: true });
    await until(() => polls.length === 6);
    assert.equal(polls[5].cursor, "third");
    assert.equal((await call("status")).weixin_receiver, "object");
    await call("toggle", { channel: "weixin", enabled: false });
    polls[5].reply("ignored");
    assert.deepEqual(sent, ["alice"]);
  } finally {
    for (const p of polls) p.reply("end");
    await mf.dispose();
  }
});
