import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { handleRequest } from "../src/index";
import { managedPage } from "../src/managed/page";
import { WEIXIN_PAIRING_PATH, WeixinPairing } from "../src/managed/weixin-pairing";
import { trustedWeixinApiOrigin, weixinCall, WEIXIN_ORIGIN, type ChannelConfig } from "../src/managed/protocol";

const origin = "https://worker.test";
const request = (body: object, headers: Record<string, string> = {}) => new Request(origin + WEIXIN_PAIRING_PATH, {
  method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers }, body: JSON.stringify(body),
});
const fakeToken = "synthetic-iLink-token";
const startReply = () => Response.json({ ret: 0, qrcode: "synthetic-ticket", qrcode_img_content: "https://liteapp.weixin.qq.com/q/synthetic-demo" });
const confirmed = () => Response.json({ status: "confirmed", bot_token: fakeToken, ilink_bot_id: "demo@im.bot", ilink_user_id: "demo@im.wechat", baseurl: "https://ilinkai.weixin.qq.com" });
afterEach(() => vi.unstubAllGlobals());

it("exposes scan controls only for the authenticated Admin route and allows embedded QR bytes", async () => {
  const page = managedPage();
  const html = await page.text();
  expect(html).toContain("添加授权");
  expect(html).toContain('id="wx-qr-box" class="wx-qr-box" hidden');
  expect(html).toContain("保存扫码配置");
  expect(page.headers.get("Content-Security-Policy")).toContain("img-src data:");
  const dispatch = vi.fn(async () => Response.json({ ran: true }));
  const config = { ...env, MUSE_ADMIN_KEY: "fictional-admin-key-123456" };
  expect((await handleRequest(request({ action: "start" }), config, dispatch)).status).toBe(401);
  expect((await handleRequest(request({ action: "start" }, { Authorization: "Bearer " + config.MUSE_ADMIN_KEY, Origin: "https://other.test" }), config, dispatch)).status).toBe(403);
  expect(dispatch).not.toHaveBeenCalled();
});

it("generates a real QR image, reads scan and PIN status, and saves the DO only after explicit confirmation", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => startReply())
    .mockImplementationOnce(async () => Response.json({ status: "scaned" }))
    .mockImplementationOnce(async () => Response.json({ status: "confirmed_but_need_verifycode" }))
    .mockImplementationOnce(async () => confirmed());
  vi.stubGlobal("fetch", fetch);
  await runInDurableObject(env.MOBILE.getByName("wechat-pairing-test"), async (instance, state) => {
    const send = (body: object) => instance.fetch(request(body));
    const response = await send({ action: "start" });
    const { id, image } = await response.json<{id: string; image: string}>();
    expect(response.status).toBe(200);
    expect(image).toMatch(/^data:image\/gif;base64,R0lGOD/);
    expect(JSON.stringify(fetch.mock.calls[0]?.[1]?.body)).not.toContain(fakeToken);
    expect((await send({ action: "apply", id })).status).toBe(409);
    expect(await (await send({ action: "status", id })).json()).toEqual({ status: "scanned" });
    expect(await (await send({ action: "status", id })).json()).toEqual({ status: "verify_code" });
    expect(await (await send({ action: "status", id })).json()).toEqual({ status: "verify_code" });
    const verified = await (await send({ action: "status", id, code: "123456" })).json();
    expect(verified).toEqual({ status: "confirmed", account: "demo@im.bot", replaces: false });
    expect(new URL(String(fetch.mock.calls.at(-1)?.[0])).searchParams.get("verify_code")).toBe("123456");
    expect(state.storage.sql.exec("SELECT * FROM config WHERE channel='weixin'").toArray()).toHaveLength(0);
    expect(await (await send({ action: "apply", id })).json()).toEqual({ ok: true, enabled: false });
    const raw = state.storage.sql.exec<{value: string}>("SELECT value FROM config WHERE channel='weixin'").one().value;
    expect(JSON.parse(raw)).toMatchObject({ account: "demo@im.bot", secret: fakeToken, allowedSenders: ["demo@im.wechat"], enabled: false });
    expect((await send({ action: "apply", id })).status).toBe(410);
    expect(fetch).toHaveBeenCalledTimes(4);
  });
});

it("preserves existing permissions for the same bot and invalidates a ticket when config changes or the user cancels", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementationOnce(async () => startReply()).mockImplementationOnce(async () => confirmed())
    .mockImplementationOnce(async () => startReply()).mockImplementationOnce(async () => startReply()));
  const pairing = new WeixinPairing();
  let config: ChannelConfig = { account: "demo@im.bot", secret: "old", enabled: true, allowedSenders: ["existing"], approvalSenders: ["existing"] };
  const save = vi.fn(async (next: ChannelConfig) => { config = next; return Response.json({ ok: true }); });
  const send = (body: object) => pairing.handle(request(body), () => config, save);
  let { id } = await (await send({ action: "start" })).json<{id: string}>();
  await send({ action: "status", id });
  await send({ action: "apply", id });
  expect(config).toEqual({ account: "demo@im.bot", secret: fakeToken, enabled: true, allowedSenders: ["existing"], approvalSenders: ["existing"], weixinApiOrigin: WEIXIN_ORIGIN });
  ({ id } = await (await send({ action: "start" })).json<{id: string}>());
  config = { ...config, enabled: false };
  expect(await (await send({ action: "status", id })).json()).toEqual({ error: "pairing_configuration_changed" });
  ({ id } = await (await send({ action: "start" })).json<{id: string}>());
  await send({ action: "cancel", id });
  expect((await send({ action: "status", id })).status).toBe(410);
  expect(save).toHaveBeenCalledTimes(1);
});

it("does not overwrite an existing bot when the QR belongs to a different account", async () => {
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementationOnce(async () => startReply()).mockImplementationOnce(async () => confirmed()));
  const pairing = new WeixinPairing();
  const current = () => ({ account: "existing-bot", secret: "previous", enabled: false, allowedSenders: ["current-owner"] });
  const save = vi.fn(async () => Response.json({ ok: true }));
  const send = (body: object) => pairing.handle(request(body), current, save);
  const { id } = await (await send({ action: "start" })).json<{id: string}>();
  expect(await (await send({ action: "status", id })).json()).toMatchObject({ status: "confirmed", replaces: true });
  expect(await (await send({ action: "apply", id })).json()).toEqual({ error: "bot_identity_immutable" });
  expect(save).not.toHaveBeenCalled();
});

it("keeps a Tencent IDC origin from scan to saved config and uses it for subsequent bot calls", async () => {
  const regional = "https://idc-3.weixin.qq.com";
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(async () => startReply())
    .mockImplementationOnce(async () => Response.json({ status: "scaned_but_redirect", redirect_host: "idc-3.weixin.qq.com" }))
    .mockImplementationOnce(async () => Response.json({ status: "confirmed", bot_token: fakeToken,
      ilink_bot_id: "regional@im.bot", ilink_user_id: "regional@im.wechat", baseurl: regional + "/" }))
    .mockImplementationOnce(async () => Response.json({ ret: 0 }));
  vi.stubGlobal("fetch", fetch);
  const pairing = new WeixinPairing();
  let next: ChannelConfig | undefined;
  const send = (body: object) => pairing.handle(request(body), () => null, async (cfg) => {
    next = cfg;
    return Response.json({ ok: true });
  });
  const { id } = await (await send({ action: "start" })).json<{id: string}>();
  expect(await (await send({ action: "status", id })).json()).toEqual({ status: "scanned" });
  expect(await (await send({ action: "status", id })).json()).toMatchObject({ status: "confirmed", account: "regional@im.bot" });
  expect((await send({ action: "apply", id })).ok).toBe(true);
  expect(next?.weixinApiOrigin).toBe(regional);
  await weixinCall("getconfig", next!, {});
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).origin))
    .toEqual([WEIXIN_ORIGIN, WEIXIN_ORIGIN, regional, regional]);
});

it("accepts only Tencent HTTPS iLink origins without credentials, paths, or non-default ports", () => {
  expect(trustedWeixinApiOrigin("https://ilinkai.wechat.com/")).toBe("https://ilinkai.wechat.com");
  expect(trustedWeixinApiOrigin("idc-3.weixin.qq.com")).toBe("https://idc-3.weixin.qq.com");
  for (const invalid of ["http://idc-3.weixin.qq.com", "https://example.test", "https://cdn.weixin.qq.com",
    "https://idc-3.weixin.qq.com:123", "https://idc-3.weixin.qq.com/login", "https://idc-3.weixin.qq.com/?q=x",
    "https://user@idc-3.weixin.qq.com", "idc-3.weixin.qq.com\n"]) {
    expect(trustedWeixinApiOrigin(invalid)).toBeNull();
  }
});
