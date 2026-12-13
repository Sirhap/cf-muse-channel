import { expect, it } from "vitest";
import { inboundMediaKey } from "../src/managed/media";

it("assigns independent safe media keys to unrelated routes and stable keys to retries", async () => {
  const original = { channel: "weixin", account: "demo-a", chat: "demo-chat", group: false };
  const id = "fixture-full-message-id";
  const key = await inboundMediaKey(original, id);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(await inboundMediaKey({ ...original }, id)).toBe(key);
  const otherKeys = await Promise.all([
    inboundMediaKey({ ...original, channel: "wecom" }, id),
    inboundMediaKey({ ...original, account: "demo-b" }, id),
    inboundMediaKey({ ...original, chat: "other-chat" }, id),
    inboundMediaKey({ ...original, group: true }, id),
    inboundMediaKey(original, "other-" + id),
  ]);
  expect(new Set([key, ...otherKeys]).size).toBe(6);
});
