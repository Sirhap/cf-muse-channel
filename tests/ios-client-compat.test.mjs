import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const demo = "fixture-relay-key-separate-from-ios-chat";
const key = "mchat_" + "m".repeat(43);
const adminKey = "fixture-only-media-admin-key";
const videoBytes = [0,0,0,16,102,116,121,112,105,115,111,109,0,0,0,0,0,0,0,9,109,111,111,118,1,0,0,0,9,109,100,97,116,1];
const origin = "https://local-fixture.invalid";

// Run the deployed entry and real SQLite-backed DO in workerd; only the outbound Muse RPC is substituted.
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { MuseCredentials, ManagedChannels } from "./src/index";
    import { CookieController } from "./src/muse";
    let sessions = 0;
    const videoPath = "workspace/imagine_media/fixture.mp4";
    const videoBytes = Uint8Array.from(${JSON.stringify(videoBytes)});
    CookieController.prototype.useRpc = async function(run) {
      await new Promise(resolve => setTimeout(resolve, 50));
      let prompt = "", session = "fixture-side-" + (++sessions), sends = 0;
      const gateway = {
        async raw(path, service, method, headers) {
          if (path !== "/media/raw/" + videoPath || method !== "GET" || headers.range !== "bytes=0-" + (videoBytes.length - 1)) throw Error("unexpected raw artifact");
          return { status: 206, headers: new Headers({"Content-Range": "bytes 0-" + (videoBytes.length - 1) + "/" + videoBytes.length}), body: videoBytes };
        },
        async call(path, service, method, payload) {
          if (path === "/fs/stat" && payload.path === videoPath) return { kind: "file", size: videoBytes.length };
          if (path === "/session/start") return { session_id: session };
          if (path === "/api/session/list/" + session) return { session_id: session, status: "completed" };
          if (!path.startsWith("/chat/history?session_id=" + session + "&")) throw Error("unexpected read " + path);
          if (!sends) return { chat_events: [] };
          const answer = prompt.includes("ORANGE-FIXTURE") ? "orange"
            : prompt.includes("BLUE-FIXTURE") ? "blue" : "missing earlier turn";
          return { chat_events: [
            { seq: 1, event_name: "message.user", message_id: "u",
              payload: { session_id: session, display_text: prompt } },
            { seq: 2, event_name: "message.assistant", message_id: "a",
              payload: { session_id: session, display_text: answer, reply_to_message_id: "u", status: "completed" } },
            ...(prompt.includes("VIDEO-FIXTURE") ? [{
              seq: 3, event_name: "delta.presentation", message_id: "p",
              payload: { session_id: session, kind: "video", role: "assistant", parent_message_id: "a",
                data: { videos: [{path: "sandbox://" + videoPath}] } },
            }] : []),
          ] };
        },
        async open(path, service, method, input) {
          if (path !== "/chat/stream" || method !== "POST" || input.session_id !== session
              || Object.keys(input.capabilities).length || ++sends !== 1) throw Error("bad or repeated submission");
          prompt = input.items[0].text;
          if (prompt.includes("IMAGE-FIXTURE")) {
            const img = input.items[1];
            if (input.items.length !== 2 || img.type !== "image" || img.mime_type !== "image/png"
                || img.filename !== "openchat-1.png" || !img.data_base64.startsWith("iVBORw0KGgo")) {
              throw Error("Vision did not forward a bounded native image item");
            }
          }
          return sends;
        },
      };
      return run(gateway, "fixture-vm");
    };
    export { MuseCredentials, ManagedChannels };
    export default worker;
  ` }, bundle: true, write: false, format: "esm", platform: "neutral", target: "es2022",
  external: ["cloudflare:workers"],
});

test("an OpenChat-shaped client can discover Muse and stream separate two-turn conversations through Worker + DO",
  { timeout: 15_000 }, async () => {
    const mf = new Miniflare({
      modules: true, script: outputFiles[0].text, cf: false, compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"], bindings: { DEMO_KEY: demo, MUSE_CHAT_API_KEY: key },
      durableObjects: { CREDENTIALS: { className: "MuseCredentials", useSQLite: true },
        MOBILE: { className: "ManagedChannels", useSQLite: true } },
      outboundService: () => { throw new Error("This test must not leave workerd"); },
    });
    try {
      const headers = { Authorization: "Bearer " + key, "Content-Type": "application/json" };
      const models = await mf.dispatchFetch(origin + "/v1/models", { headers });
      assert.equal(models.status, 200);
      const model = (await models.json()).data[0].id;
      assert.equal(model, "muse");
      async function send(messages) {
        const response = await mf.dispatchFetch(origin + "/v1/chat/completions", { method: "POST", headers,
          body: JSON.stringify({ model, messages, stream: true }) });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("Content-Type"), /^text\/event-stream/);
        const frames = (await response.text()).trim().split("\n\n");
        assert.equal(frames.pop(), "data: [DONE]");
        const chunks = frames.map(s => JSON.parse(s.slice(6)).choices[0]);
        assert.equal(chunks.at(-1).finish_reason, "stop");
        return chunks.map(c => c.delta.content ?? "").join("");
      }
      const u = content => ({ role: "user", content });
      const a = content => ({ role: "assistant", content });
      const first = [u("Remember ORANGE-FIXTURE")];
      const second = [u("Remember BLUE-FIXTURE")];
      const title = [{ role: "system",
        content: "Generate a concise chat title of 2 to 6 words that captures the user's message. Reply with only the title. Do not use quotation marks, trailing punctuation, prefixes like \"Title:\", or explanations.",
      }, ...first];
      // The shipping iOS client launches this title request alongside its first reply.
      assert.deepEqual(await Promise.all([send(title), send(first)]), ["Remember ORANGE-FIXTURE", "orange"]);
      assert.equal(await send(second), "blue");
      assert.deepEqual(await Promise.all([
        send([...first, a("orange"), u("What word?")]),
        send([...second, a("blue"), u("What word?")]),
      ]), ["orange", "blue"]);
      const rawImage = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Z9l8AAAAASUVORK5CYII=";
      const vision = await mf.dispatchFetch(origin + "/v1/chat/completions", { method: "POST", headers,
        body: JSON.stringify({ model: "muse-vision", messages: [{role:"user",content:[
          {type:"image_url",image_url:{url:"data:image/png;base64,"+rawImage}},
          {type:"text",text:"IMAGE-FIXTURE, remember ORANGE-FIXTURE"},
        ]}] }),
      });
      assert.equal(vision.status,200);
      const visionBody = await vision.json();
      assert.equal(visionBody.model,"muse-vision");
      assert.equal(visionBody.choices[0].message.content,"orange");
      const rejected = await mf.dispatchFetch(origin + "/v1/chat/completions", { method: "POST",
        headers: { ...headers, Authorization: "Bearer " + demo },
        body: JSON.stringify({ model, messages: first }) });
      assert.equal(rejected.status, 401);
    } finally { await mf.dispose(); }
  });

test("publishes a current-turn MP4 as a private browser link, not as inline SSE media or a workspace URL",
  { timeout: 15_000 }, async () => {
    const mf = new Miniflare({
      modules: true, script: outputFiles[0].text, cf: false, compatibilityDate: "2026-07-01",
      compatibilityFlags: ["nodejs_compat"], bindings: { DEMO_KEY: demo, MUSE_CHAT_API_KEY: key, MUSE_ADMIN_KEY: adminKey },
      durableObjects: { CREDENTIALS: { className: "MuseCredentials", useSQLite: true },
        MOBILE: { className: "ManagedChannels", useSQLite: true } },
      outboundService: () => { throw new Error("This test must not leave workerd"); },
    });
    try {
      const send = (stream, messages) => mf.dispatchFetch(origin + "/v1/chat/completions", { method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json",
          "X-Muse-Chat-Origin": "https://untrusted.test" },
        body: JSON.stringify({ model: "muse", messages, stream }),
      });
      const user = { role:"user", content:"生成一段视频 VIDEO-FIXTURE" };
      for (const streaming of [true, false]) {
        const answer = await send(streaming, [user]);
        assert.equal(answer.status, 200);
        const raw = await answer.text();
        if (streaming) assert.match(raw, /data: \[DONE\]/);
        assert.doesNotMatch(raw, /untrusted\.test|workspace\/imagine_media|data:video\/mp4/);
        const link = raw.match(/https:\/\/local-fixture\.invalid\/v1\/media#[a-f0-9.-]+/)?.[0];
        assert.ok(link);
        const { hash, pathname } = new URL(link);
        const landing = await mf.dispatchFetch(origin + pathname);
        assert.equal(landing.status, 200);
        assert.equal(landing.headers.get("Referrer-Policy"), "no-referrer");
        const content = origin + "/v1/media/content";
        assert.equal((await mf.dispatchFetch(content)).status, 404);
        assert.equal((await mf.dispatchFetch(content, { headers: { Authorization: "Bearer " + key } })).status, 404);
        const token = hash.slice(1);
        const response = await mf.dispatchFetch(content, { headers: { Authorization: "Bearer " + token } });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("Content-Type"), "video/mp4");
        assert.equal(response.headers.get("Cache-Control"), "no-store");
        assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], videoBytes);
        const tampered = token.slice(0,-1) + (token.endsWith("0") ? "1" : "0");
        assert.equal((await mf.dispatchFetch(content, { headers: { Authorization: "Bearer " + tampered } })).status, 404);
      }
    } finally { await mf.dispose(); }
  });
