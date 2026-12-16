import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const demo = "fixture-relay-key-separate-from-ios-chat";
const key = "mchat_" + "m".repeat(43);
const origin = "https://local-fixture.invalid";

// Run the deployed entry and real SQLite-backed DO in workerd; only the outbound Muse RPC is substituted.
const { outputFiles } = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import worker, { MuseCredentials, ManagedChannels } from "./src/index";
    import { CookieController } from "./src/muse";
    let sessions = 0;
    CookieController.prototype.useRpc = async function(run) {
      await new Promise(resolve => setTimeout(resolve, 50));
      let prompt = "", session = "fixture-side-" + (++sessions), sends = 0;
      const gateway = {
        async call(path) {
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
          ] };
        },
        async open(path, service, method, input) {
          if (path !== "/chat/stream" || method !== "POST" || input.session_id !== session
              || Object.keys(input.capabilities).length || ++sends !== 1) throw Error("bad or repeated submission");
          prompt = input.items[0].text;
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
      const rejected = await mf.dispatchFetch(origin + "/v1/chat/completions", { method: "POST",
        headers: { ...headers, Authorization: "Bearer " + demo },
        body: JSON.stringify({ model, messages: first }) });
      assert.equal(rejected.status, 401);
    } finally { await mf.dispose(); }
  });
