import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { OpenChatVideos, omitOpenChatMediaLinks, verifyVideoAccess } from "../src/openchat-media-links";
import { readChatInput } from "../src/openai-chat";

const secret = "mchat_" + "B".repeat(43);
const origin = "https://example.test";

describe("OpenChat temporary video links", () => {
  it("expires signed access and rejects other signing secrets", async () => {
    const stub = env.CREDENTIALS.getByName("openchat-video-ttl");
    const link = await runInDurableObject(stub, async (_, state) =>
      new OpenChatVideos(state.storage).publish(Uint8Array.of(1, 2, 3), secret, origin));
    const token = new URL(link!).hash.slice(1);
    const id = await verifyVideoAccess(token, secret);
    expect(id).toBeTruthy();
    expect(await verifyVideoAccess(token, "mchat_" + "C".repeat(43))).toBeNull();
    try {
      vi.setSystemTime(Date.now() + 16 * 60_000);
      expect(await verifyVideoAccess(token, secret)).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("stores no token, caps storage count and can reassemble video across chunk boundaries", async () => {
    const stub = env.CREDENTIALS.getByName("openchat-video-store");
    await runInDurableObject(stub, async (_, state) => {
      const store = new OpenChatVideos(state.storage);
      const bytes = new Uint8Array(1024 * 1024 + 3);
      bytes[512 * 1024 - 1] = 4;
      bytes[512 * 1024] = 5;
      bytes[1024 * 1024 + 2] = 8;
      const issued = [];
      for (let i = 0; i < 4; i++) issued.push((await store.publish(bytes, secret, origin))!);
      expect(await store.publish(bytes, secret, origin)).toBeNull();
      const tokens = issued.map((link) => new URL(link).hash.slice(1));
      const first = (await verifyVideoAccess(tokens[0], secret))!;
      const last = (await verifyVideoAccess(tokens.at(-1)!, secret))!;
      expect(store.response(first).status).toBe(200);
      const final = store.response(last);
      expect(final.status).toBe(200);
      const copy = new Uint8Array(await final.arrayBuffer());
      expect(copy.length).toBe(bytes.length);
      expect([copy[512 * 1024 - 1], copy[512 * 1024], copy.at(-1)]).toEqual([4, 5, 8]);
      const manifests = state.storage.sql.exec("SELECT * FROM openchat_videos").toArray();
      expect(manifests).toHaveLength(4);
      expect(JSON.stringify(manifests)).not.toContain(tokens.at(-1));
      expect(state.storage.sql.exec("SELECT id FROM openchat_video_chunks").toArray()).toHaveLength(12);
      state.storage.sql.exec("UPDATE openchat_videos SET expires=0");
      expect(store.response(first).status).toBe(404);
      OpenChatVideos.pruneExisting(state.storage);
      expect(state.storage.sql.exec("SELECT id FROM openchat_videos").toArray()).toHaveLength(0);
      expect(state.storage.sql.exec("SELECT id FROM openchat_video_chunks").toArray()).toHaveLength(0);
    });
  });

  it("redacts capability links from every forwarded chat role, but preserves ordinary links", async () => {
    const link = origin + "/v1/media#1797423456.73807a88-d000-4a94-9999-370d87e9d944." + "a".repeat(64);
    const normal = origin + "/page";
    expect(omitOpenChatMediaLinks(normal)).toBe(normal);
    const request = new Request(origin + "/v1/chat/completions", { method: "POST", body: JSON.stringify({
      model: "muse",
      messages: [{ role: "assistant", content: "[视频](" + link + ")" },
        { role: "user", content: "这个视频 " + link + "，页面 " + normal }],
    }) });
    const input = await readChatInput(request);
    expect(input.prompt).not.toContain(link);
    expect(input.prompt).not.toContain("#1797423456");
    expect(input.prompt).toContain(normal);
  });
});
