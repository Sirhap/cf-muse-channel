import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import worker from "../src/index";
import { managedPage } from "../src/managed/page";
import { MANAGED_BOTS_PATH } from "../src/managed/bots";
import { ManagedStore } from "../src/managed/store";

const base = "https://worker.test";
const key = "synthetic-multi-bot-admin-key";
const config = { ...env, MUSE_ADMIN_KEY: key };
const get = (path: string) => worker.fetch(new Request(base + path, { headers: { Authorization: "Bearer " + key } }), config);
const post = (path: string, body: object) => worker.fetch(new Request(base + path, {
  method: "POST", body: JSON.stringify(body), headers: { Origin: base, "Content-Type": "application/json", Authorization: "Bearer " + key },
}), config);
const wx1 = "weixin-00000000-0000-0000-0000-000000000101";
const wx2 = "weixin-00000000-0000-0000-0000-000000000102";
const wx3 = "weixin-00000000-0000-0000-0000-000000000103";
const wc1 = "wecom-00000000-0000-0000-0000-000000000104";
const wc2 = "wecom-00000000-0000-0000-0000-000000000105";
const slot = (s: string, action: string) => MANAGED_BOTS_PATH + "/" + s + "/" + action;
const fixture = (account: string, sender: string) => ({ enabled: false, account, allowedSenders: [sender], secret: "fixture-token-" + account });

it("registers two extra bots of each kind, scopes credentials and message state, and leaves the default bot unchanged", async () => {
  expect((await post("/admin/managed/weixin", fixture("primary-wx", "primary-sender"))).status).toBe(200);
  for (const [id, type, account] of [[wx1,"weixin","wx-a"],[wx2,"weixin","wx-b"],[wc1,"wecom","wc-a"],[wc2,"wecom","wc-b"]]) {
    expect((await post(slot(id,type), fixture(account, "sender-" + account))).status).toBe(200);
    const reveal = await (await post(slot(id,"reveal"), {})).json<Record<string,{account: string; allowedSenders: string[]; secret?: string} | null>>();
    expect(reveal[type]).toMatchObject({account,allowedSenders:["sender-" + account]});
    expect(reveal[type]?.secret).toBeUndefined();
    expect(reveal[type === "weixin" ? "wecom" : "weixin"]).toBeNull();
  }
  const listed = await (await get(MANAGED_BOTS_PATH)).json<{bots: Array<{slot: string; account: string}>}>();
  expect(listed.bots.map((b) => b.slot).sort()).toEqual([wx1,wx2,wc1,wc2].sort());
  expect(JSON.stringify(listed)).not.toContain("fixture-token");
  expect(await (await post(slot(wx3,"weixin"), fixture("WX-A", "new-sender"))).json()).toEqual({ error: "duplicate_bot" });
  expect(await (await post(slot(wx1,"weixin"), fixture("new-bot", "other-sender"))).json()).toEqual({ error: "bot_identity_immutable" });
  expect((await post(slot(wc1,"weixin/qr"), {action:"start"})).status).toBe(404);
  expect((await post(slot(wx1,"wecom"), fixture("bad", "bad"))).status).toBe(404);
  expect((await get(slot(wx1,"status"))).status).toBe(200);
  const defaultBot=await (await post("/admin/managed/reveal",{})).json<{weixin:{account:string}}>();
  expect(defaultBot.weixin.account).toBe("primary-wx");
  for (const [name, account] of [[wx1,"wx-a"],[wx2,"wx-b"]]) {
    await runInDurableObject(env.MOBILE.getByName(name), async (_instance,state) => {
      const store=new ManagedStore(state.storage.sql);
      const route={channel:"weixin" as const,account,chat:"same-chat",sender:"same-chat",group:false,context:"fixture",id:"same-id",text:account};
      expect(store.ingest(route)?.id).toBe(1);
      expect(state.storage.sql.exec<{text:string}>("SELECT text FROM tasks").one().text).toBe(account);
    });
  }
  expect((await worker.fetch(new Request(base + slot(wx1,"status")), config)).status).toBe(401);
});

it("renders an authenticated directory and isolated editor without auto-displaying a WeChat QR code", async () => {
  expect(await managedPage(true).text()).toContain("添加企微机器人");
  expect(await managedPage(true).text()).toContain("添加微信授权");
  const editor = await managedPage(true,{slot:wx1}).text();
  expect(editor).toContain('const apiBase = "' + MANAGED_BOTS_PATH + "/" + wx1 + '"');
  expect(editor).toContain('id="wx-qr-box" class="wx-qr-box" hidden');
  expect(editor).toContain('class="panel editor bot-scope-hidden" aria-labelledby="title-wecom"');
});
