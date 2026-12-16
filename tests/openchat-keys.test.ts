import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const origin = "https://openchat.test";
const adminKey = "separate-fixture-admin";
const configuredKey = "mchat_" + "A".repeat(43);
const relayKey = "separate-test-relay-key-long-enough";
const keyPath = "/admin/openchat/key";
const revealPath = keyPath + "/reveal";

function fixture(name: string) {
  const coordinator = env.CREDENTIALS.getByName(name);
  const bindings = {
    ...env, DEMO_KEY: relayKey, MUSE_ADMIN_KEY: adminKey, MUSE_CHAT_API_KEY: configuredKey,
    CREDENTIALS: { getByName: () => coordinator },
  } as unknown as Env;
  const send = worker.fetch.bind(worker);
  return { coordinator, send: (path: string, init: RequestInit = {}, override = bindings) =>
    send(new Request(origin + path, init), override), bindings };
}

describe("OpenChat console credentials", () => {
  it("shows the configured card only to signed-in administrators and never renders the configured key", async () => {
    const { send, bindings } = fixture("openchat-console-view");
    const guest = await send("/admin/managed");
    expect(guest.status).toBe(303);
    const login = await send("/admin/login", { method: "POST",
      headers: { Origin: origin }, body: new URLSearchParams({ password: adminKey }) });
    expect(login.status).toBe(303);
    const headers = { Cookie: login.headers.get("Set-Cookie")!.split(";")[0] };
    const managed = await (await send("/admin/managed", { headers })).text();
    expect(managed).toContain('id="openchat-panel"');
    expect(managed).toContain("接入已启用");
    expect(managed).toContain("生成 Key");
    expect(managed).not.toContain(configuredKey);
    const scoped = await (await send("/admin/managed/bots/weixin-" + crypto.randomUUID(), { headers })).text();
    expect(scoped).not.toContain('id="openchat-panel"');
    const unconfigured = { ...bindings, MUSE_CHAT_API_KEY: undefined } as unknown as Env;
    expect(await (await send("/admin/managed", { headers }, unconfigured)).text()).toContain("接入未配置");
    expect((await send(keyPath, { headers }, unconfigured)).status).toBe(404);
  });

  it("issues one revocable chat-only key and only reveals plaintext after authenticated same-origin action", async () => {
    const { send, coordinator } = fixture("openchat-console-key");
    const login = await send("/admin/login", { method: "POST",
      headers: { Origin: origin }, body: new URLSearchParams({ password: adminKey }) });
    const session = { Cookie: login.headers.get("Set-Cookie")!.split(";")[0], Origin: origin };
    expect((await send(keyPath, { method: "POST", headers: { Origin: origin, Authorization: "Bearer " + adminKey } })).status).toBe(401);
    expect((await send(keyPath, { method: "POST", headers: { ...session, Origin: "https://other.test" } })).status).toBe(403);
    const attempt = () => send(keyPath, { method: "POST", headers: session });
    const attempts = await Promise.all([attempt(), attempt()]);
    expect(attempts.map(result => result.status).sort()).toEqual([201, 409]);
    const installed = attempts.find(result => result.status === 201)!;
    expect(installed.headers.get("Cache-Control")).toBe("no-store");
    const { key } = await installed.json<{ key: string }>();
    expect(key).toMatch(/^mchat_ui_[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
    expect(await (await send(keyPath, { headers: session })).json()).toEqual({ issued: true, revealable: true });
    expect((await send(revealPath, { headers: session })).status).toBe(404);
    expect((await send(revealPath, { method: "POST", headers: { Origin: origin, Authorization: "Bearer " + adminKey } })).status).toBe(401);
    expect((await send(revealPath, { method: "POST", headers: { ...session, Origin: "https://other.test" } })).status).toBe(403);
    const reveal = () => send(revealPath, { method: "POST", headers: session });
    const disclosed = await reveal();
    expect(disclosed.headers.get("Cache-Control")).toBe("no-store");
    expect(await disclosed.json()).toEqual({ key });
    await runInDurableObject(coordinator, async (_, state) => {
      expect(JSON.stringify(state.storage.sql.exec("SELECT * FROM openchat_key").toArray())).not.toContain(key);
      const row = state.storage.sql.exec<{ iv: ArrayBuffer; ciphertext: ArrayBuffer }>("SELECT iv,ciphertext FROM openchat_key_reveal").one();
      expect(row.iv.byteLength).toBe(12);
      expect(row.ciphertext.byteLength).toBe(key.length + 16);
      expect(new TextDecoder().decode(row.ciphertext)).not.toContain(key);
      // Existing installations before this release had only the active hash.
      state.storage.sql.exec("DELETE FROM openchat_key_reveal");
    });
    expect(await (await send(keyPath, { headers: session })).json()).toEqual({ issued: true, revealable: false });
    expect((await reveal()).status).toBe(409);
    const restore = (value: string) => send(revealPath, {
      method: "PUT", headers: { ...session, "Content-Type": "text/plain" }, body: value,
    });
    expect((await restore(configuredKey)).status).toBe(409);
    expect((await restore("x".repeat(257))).status).toBe(413);
    expect((await restore(key)).status).toBe(200);
    expect(await (await reveal()).json()).toEqual({ key });

    const models = (token: string) => send("/v1/models", { headers: { Authorization: "Bearer " + token } });
    const requestTitle = (token: string) => send("/v1/chat/completions", {
      method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "muse", messages: [
        { role: "system", content: 'Generate a concise chat title of 2 to 6 words that captures the user\'s message. Reply with only the title. Do not use quotation marks, trailing punctuation, prefixes like "Title:", or explanations.' },
        { role: "user", content: "生成一个标题" },
      ] }),
    });
    expect((await models(key)).status).toBe(200);
    expect((await requestTitle(key)).status).toBe(200);
    expect((await models(key.replace(/^mchat_ui_./, key[9] === "A" ? "mchat_ui_B" : "mchat_ui_A"))).status).toBe(401);
    expect((await send("/ws", { headers: { Authorization: "Bearer " + key } })).status).toBe(401);
    expect((await send(keyPath, { headers: { Authorization: "Bearer " + key } })).status).toBe(401);
    expect((await send(keyPath, { method: "DELETE", headers: { ...session, Origin: "https://other.test" } })).status).toBe(403);
    expect((await send(keyPath, { method: "DELETE", headers: session })).status).toBe(200);
    expect((await models(key)).status).toBe(401);
    expect((await reveal()).status).toBe(409);
    expect((await restore(key)).status).toBe(409);
    expect((await requestTitle(key)).status).toBe(401);
    expect((await models(configuredKey)).status).toBe(200);
    expect((await attempt()).status).toBe(201);
  });
});
