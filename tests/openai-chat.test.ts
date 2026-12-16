import { describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { ChatQueue, readChatInput, runMuseChat, serveChat } from "../src/openai-chat";

const key = "mchat_" + "B".repeat(43);
const demo = "relay-test-credential-not-a-chat-key";
const origin = "https://worker.test";
const reply = (value: unknown) => new Response(JSON.stringify(value));
const body = (text: string, opts: Record<string, unknown> = {}) => ({
  model: "muse", messages: [{ role: "user", content: text }], ...opts,
});
function request(data: unknown, token = key) {
  return new Request(origin + "/v1/chat/completions", { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(data) });
}

describe("OpenChat-compatible text entry", () => {
  it("serializes real chats, rejects overflow and skips a cancelled or expired waiter", async () => {
    const queue = new ChatQueue(20, 2);
    const first = await queue.acquire(new AbortController().signal);
    const cancel = new AbortController();
    const second = queue.acquire(cancel.signal);
    const third = queue.acquire(new AbortController().signal);
    expect(await queue.acquire(new AbortController().signal)).toBeNull();
    cancel.abort();
    expect(await second).toBeNull();
    first!();
    const thirdRelease = await third;
    expect(thirdRelease).toBeTypeOf("function");
    expect(await queue.acquire(new AbortController().signal)).toBeNull();
    thirdRelease!();
    expect(await queue.acquire(new AbortController().signal)).toBeTypeOf("function");
  });
  it("discovers one model and uses a separate chat key without touching other routes", async () => {
    const forwarded = vi.fn(async (r: Request) => { expect(new URL(r.url).hostname).toBe("internal"); return reply(await r.json()); });
    const env = { DEMO_KEY: demo, MUSE_CHAT_API_KEY: key,
      CREDENTIALS: { getByName: () => ({ fetch: forwarded }) } } as unknown as Env;
    const models = await worker.fetch(new Request(origin + "/v1/models", { headers: { Authorization: "Bearer " + key } }), env);
    expect(await models.json()).toMatchObject({ object: "list", data: [{ id: "muse" }] });
    expect(models.headers.get("Cache-Control")).toBe("no-store");
    expect((await worker.fetch(request(body("Hi"), demo), env)).status).toBe(401);
    expect((await worker.fetch(request(body("Hi")), { ...env, MUSE_CHAT_API_KEY: undefined })).status).toBe(404);
    expect((await worker.fetch(request(body("Hi")), { ...env, DEMO_KEY: key })).status).toBe(404);
    expect((await worker.fetch(new Request(origin + "/ws", {
      headers: { Authorization: "Bearer " + key, Upgrade: "websocket" },
    }), env)).status).toBe(401);
    expect((await worker.fetch(new Request(origin + "/internal/openai-chat", {
      headers: { Authorization: "Bearer " + demo },
    }), env)).status).toBe(404);
    expect(forwarded).not.toHaveBeenCalled();
    expect((await worker.fetch(request(body("Hi")), env)).status).toBe(200);
    expect(forwarded).toHaveBeenCalledOnce();
  });

  it("preserves two-turn text context but rejects tools, images and oversized uploads", async () => {
    const messages = [{ role: "system", content: "CLIENT-SKILL-MARKER" }, { role: "developer", content: "CLIENT-DEVELOPER-MARKER" },
      { role: "user", content: "My word is orange." },
      { role: "assistant", content: "Understood." }, { role: "user", content: [{ type: "text", text: "What is it?" }] }];
    const { prompt } = await readChatInput(request(body("", { messages })));
    expect(prompt).toContain("My word is orange.");
    expect(prompt).toContain("What is it?");
    expect(prompt).not.toMatch(/CLIENT-SKILL-MARKER|CLIENT-DEVELOPER-MARKER/);
    expect((await readChatInput(request(body("", { messages: [messages[0], messages[2]] })))).prompt).toBe("My word is orange.");
    const runner = vi.fn();
    for (const bad of [body("Hi", { tools: [{ type: "function" }] }),
      body("", { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.test" } }] }] }),
      body("Hi", { messages: [{ role: "tool", content: "untrusted tool output" }] })]) {
      expect((await serveChat(request(bad), runner)).status).toBe(400);
    }
    expect((await serveChat(request(body("X".repeat(50_000))), runner)).status).toBe(413);
    expect(runner).not.toHaveBeenCalled();
  });

  it("returns OpenAI-shaped JSON, correctly terminated SSE, and explicit errors", async () => {
    const run = async (_: string, _signal: AbortSignal, emit: (delta: string) => void) => {
      emit("橘"); emit("子"); return "橘子";
    };
    const normal = await serveChat(request(body("hi")), run);
    expect(await normal.json()).toMatchObject({ object: "chat.completion", choices: [{
      index: 0, message: { role: "assistant", content: "橘子" }, finish_reason: "stop",
    }] });
    const stream = await serveChat(request(body("hi", { stream: true })), run);
    expect(stream.headers.get("Content-Type")).toContain("text/event-stream");
    const lines = (await stream.text()).trim().split("\n\n");
    expect(lines.at(-1)).toBe("data: [DONE]");
    expect(lines.slice(0, -1).map(line => JSON.parse(line.slice(6)).choices[0].delta.content)).toEqual(["", "橘", "子", undefined]);
    const bad = await serveChat(request(body("hi", { stream: true })), async () => { throw new Error("private backend text"); });
    const error = await bad.text();
    expect(error).toContain("muse_unavailable");
    expect(error).not.toMatch(/private backend text|\[DONE\]/);
    expect((await serveChat(request(body("hi", { stream: true })), run, () => null)).status).toBe(429);
  });

  it("cancels a running stream and releases its admission only after the operation exits", async () => {
    const release = vi.fn();
    let signal: AbortSignal | undefined;
    const response = await serveChat(request(body("hi", { stream: true })), async (_, s) => {
      signal = s;
      await new Promise<void>(resolve => s.addEventListener("abort", () => resolve(), { once: true }));
      throw new Error("cancelled");
    }, () => release);
    expect(release).not.toHaveBeenCalled();
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    expect(signal?.aborted).toBe(true);
  });

  it("bypasses Muse admission only for the exact OpenChat title request", async () => {
    const prompt = "Generate a concise chat title of 2 to 6 words that captures the user's message. "
      + "Reply with only the title. Do not use quotation marks, trailing punctuation, prefixes like \"Title:\", or explanations.";
    const runner = vi.fn();
    const rejectAdmission = vi.fn(() => null);
    const title = await serveChat(request(body("", { messages: [
      { role: "system", content: prompt }, { role: "user", content: "你好！ 今天聊什么？" },
    ] })), runner, rejectAdmission);
    expect(title.status).toBe(200);
    expect(await title.json()).toMatchObject({ choices: [{ message: { role: "assistant", content: "你好！ 今天聊什么" } }] });
    expect(rejectAdmission).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
    const chat = await serveChat(request(body("Generate a chat title for me.")), runner, rejectAdmission);
    expect(chat.status).toBe(429);
    expect(rejectAdmission).toHaveBeenCalledOnce();
  });
});

describe("Muse side chat transport", () => {
  function simulated(name: string, answer: string) {
    let reads = 0;
    let prompt = "";
    const user = () => ({ seq: 1, event_name: "message.user", message_id: "u1", payload: { display_text: prompt, session_id: name } });
    const msg = (text: string, status: string, mid = "m1") => ({
      seq: 3, event_name: "message.assistant", message_id: mid,
      payload: { display_text: text, status, session_id: name, reply_to_message_id: "u1" },
    });
    const call = vi.fn(async (path: string): Promise<unknown> => {
      if (path === "/session/start") return { session_id: name };
      if (path.startsWith("/api/session/list/")) return { id: name, status: reads === 3 ? "working" : "completed" };
      if (path.startsWith("/chat/history")) {
        expect(path).toContain(encodeURIComponent(name));
        reads++;
        if (reads === 1) return { chat_events: [{ ...msg("stale answer", "completed"), seq: 0 }] };
        return { chat_events: [user(), msg(reads === 2 ? answer.slice(0, 1) : answer,
          reads === 2 ? "in_progress" : "completed"),
        { ...msg("foreign", "completed", "m2"), payload: { ...msg("foreign", "completed").payload, session_id: "someone-else" } }] };
      }
      throw new Error("Unexpected call: " + path);
    });
    const open = vi.fn(async (_path: string, _service: number, _method: string,
      data: { session_id: string; items: Array<{ text: string }> }) => {
      expect(data.session_id).toBe(name);
      prompt = data.items[0].text;
      return 7;
    });
    return { call, open };
  }

  it("scopes every turn to a fresh Muse session and streams only increasing visible text", async () => {
    const a = simulated("session-a", "红橘"), b = simulated("session-b", "蓝莓");
    const deltasA: string[] = [], deltasB: string[] = [];
    const signal = new AbortController().signal;
    const wait = async () => {};
    expect(await Promise.all([
      runMuseChat(a, "First discussion", signal, text => deltasA.push(text), wait),
      runMuseChat(b, "Second discussion", signal, text => deltasB.push(text), wait),
    ])).toEqual(["红橘", "蓝莓"]);
    expect(deltasA).toEqual(["红", "橘"]); expect(deltasB).toEqual(["蓝", "莓"]);
    expect(a.open).toHaveBeenCalledOnce(); expect(b.open).toHaveBeenCalledOnce();
    expect(a.call.mock.calls.some(([path]) => path === "/chat/cancel")).toBe(false);
  });

  it("does not retry a failed submit and cancels only its own new session", async () => {
    const rpc = simulated("only-mine", "unused");
    rpc.open.mockRejectedValueOnce(new Error("uncertain send"));
    await expect(runMuseChat(rpc, "Hello", new AbortController().signal, vi.fn(), async () => {})).rejects.toThrow();
    expect(rpc.open).toHaveBeenCalledOnce();
    expect(rpc.call).toHaveBeenCalledWith("/chat/cancel", 0, "POST", { session_id: "only-mine" }, 3000);
  });
});
