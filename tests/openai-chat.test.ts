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
  it("discovers text and vision models and uses a separate chat key without touching other routes", async () => {
    const forwarded = vi.fn(async (r: Request) => { expect(new URL(r.url).hostname).toBe("internal"); return reply(await r.json()); });
    const env = { DEMO_KEY: demo, MUSE_CHAT_API_KEY: key,
      CREDENTIALS: { getByName: () => ({ fetch: forwarded }) } } as unknown as Env;
    const models = await worker.fetch(new Request(origin + "/v1/models", { headers: { Authorization: "Bearer " + key } }), env);
    const catalog = await models.json<{ object: string; data: Array<Record<string, unknown>> }>();
    expect(catalog).toMatchObject({ object: "list", data: [{ id: "muse" }, { id: "muse-vision" }] });
    expect(catalog.data[0].architecture).toEqual({ input_modalities: ["text"], output_modalities: ["text", "image"] });
    expect(catalog.data[1].architecture).toEqual({ input_modalities: ["text", "image"], output_modalities: ["text", "image"] });
    expect(catalog.data[0].supported_parameters).toEqual(["stream", "modalities"]);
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

  it("keeps generated image replies within the vision input budget for the client's next turn", async () => {
    const runner = vi.fn(async (_prompt: string, _signal: AbortSignal, _emit: (s: string) => void,
      options: { outputImageByteLimit?: number }) => {
      expect(options.outputImageByteLimit).toBe(1024 * 1024);
      return "ok";
    });
    const res = await serveChat(request(body("Tell me what you see", { model: "muse-vision" })), runner);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ model: "muse-vision" });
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
    const failure = JSON.parse(error.trim().split("\n\n").at(-1)!.slice(6));
    expect(failure.choices[0].delta.content).toContain("未收到完整结果");
    expect((await serveChat(request(body("hi", { stream: true })), run, () => null)).status).toBe(429);
  });

  it("keeps partial text separate from the visible OpenChat failure without replaying the turn", async () => {
    const interrupted = vi.fn(async (_prompt: string, _signal: AbortSignal, emit: (text: string) => void) => {
      emit("这是一段未完的文字");
      throw new Error("private diagnostic");
    });
    const stream = await serveChat(request(body("hi", { stream: true })), interrupted);
    const payload = await stream.text();
    expect(interrupted).toHaveBeenCalledOnce();
    expect(payload).not.toMatch(/private diagnostic|\[DONE\]/);
    // Mirror OpenAICompatibleClient.streamText: it only takes choices[0].delta.content.
    const frames = payload.trim().split("\n\n").map(line => JSON.parse(line.slice(6)));
    expect(frames.map(frame => frame.choices[0].delta.content).join(""))
      .toMatch(/^这是一段未完的文字\n\n> Muse 回复中断/);
    expect(frames.at(-1).error.code).toBe("muse_unavailable");
  });

  it("sends generated media in the image fields OpenChat reads, without an input vision claim", async () => {
    const uri = "data:image/webp;base64,UklGRg==";
    const input = body("生成个图片", { stream: true, modalities: ["image", "text"] });
    const run = vi.fn(async (_: string, _signal: AbortSignal, emit: (text: string) => void,
      output: { expectsImage?: boolean; onImage?: (url: string) => void }) => {
      expect(output.expectsImage).toBe(true);
      emit("图片已生成");
      output.onImage?.(uri);
      return "图片已生成";
    });
    const part = { type: "image_url", image_url: { url: uri } };
    const stream = await serveChat(request(input), run);
    const frames = (await stream.text()).trim().split("\n\n");
    expect(frames.at(-1)).toBe("data: [DONE]");
    expect(frames.slice(0, -1).map(frame => JSON.parse(frame.slice(6)).choices[0].delta))
      .toContainEqual({ images: [part] });
    const json = await serveChat(request({ ...input, stream: false }), run);
    expect(await json.json()).toMatchObject({ choices: [{ message: { content: "图片已生成", images: [part] } }] });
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

  it("wakes a polled stream on a matching live event but never forwards its payload", async () => {
    const base = simulated("live-side", "红橘");
    let notify: ((event: unknown) => void) | undefined;
    const rpc = { ...base, subscribe: vi.fn(async (_path: string, _body: unknown, onEvent: (event: unknown) => void) => {
      notify = onEvent;
    }) };
    const waits: AbortSignal[] = [];
    const wait = vi.fn(async (_ms: number, signal: AbortSignal) => {
      waits.push(signal);
      if (waits.length !== 1) return;
      notify!({ event: "message.assistant", payload: { session_id: "unrelated", display_text: "private" } });
      expect(signal.aborted).toBe(false);
      notify!({ event: "unrecognized", payload: { session_id: "live-side" } });
      expect(signal.aborted).toBe(false);
      notify!({ event: "message.assistant", payload: { session_id: "live-side", display_text: "not validated" } });
      expect(signal.aborted).toBe(true);
      signal.throwIfAborted();
    });
    const deltas: string[] = [];
    const external = new AbortController();
    expect(await runMuseChat(rpc, "hello", external.signal, text => deltas.push(text), wait)).toBe("红橘");
    expect(deltas).toEqual(["红", "橘"]);
    expect(external.signal.aborted).toBe(false);
    expect(rpc.subscribe).toHaveBeenCalledExactlyOnceWith("/chat/subscribe",
      { session_id: "live-side", capabilities: ["chat_cancel", "delta_stream"] }, expect.any(Function));
    expect(waits).toHaveLength(2);
    expect(rpc.open).toHaveBeenCalledOnce();
  });

  it("keeps bounded polling and does not resubmit when live subscription is refused", async () => {
    const base = simulated("old-transport", "hello");
    const rpc = { ...base, subscribe: vi.fn(async () => { throw new Error("not supported"); }) };
    const wait = vi.fn(async () => {});
    expect(await runMuseChat(rpc, "hello", new AbortController().signal, vi.fn(), wait)).toBe("hello");
    expect(wait.mock.calls).toHaveLength(2);
    expect(rpc.open).toHaveBeenCalledOnce();
  });

  it("does not retry a failed submit and cancels only its own new session", async () => {
    const rpc = simulated("only-mine", "unused");
    rpc.open.mockRejectedValueOnce(new Error("uncertain send"));
    await expect(runMuseChat(rpc, "Hello", new AbortController().signal, vi.fn(), async () => {})).rejects.toThrow();
    expect(rpc.open).toHaveBeenCalledOnce();
    expect(rpc.call).toHaveBeenCalledWith("/chat/cancel", 0, "POST", { session_id: "only-mine" }, 3000);
  });

  it("uses the current turn’s late image and renders widget labels as text", async () => {
    const prompt = "生成图片";
    const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ8sAAAAASUVORK5CYII="), x => x.charCodeAt(0));
    const path = "workspace/imagine_media/unit-fixture.png";
    let reads = 0;
    const rpc = {
      open: vi.fn(async () => 1),
      raw: vi.fn(async () => ({ status: 200, body: bytes })),
      call: vi.fn(async (endpoint: string): Promise<unknown> => {
        if (endpoint === "/session/start") return { session_id: "side" };
        if (endpoint.startsWith("/api/session/list/")) return { session_id: "side", status: "completed" };
        if (endpoint === "/fs/stat") return { kind: "file", size: bytes.length };
        reads++;
        if (reads === 1) return { chat_events: [] };
        const user = { event_name: "message.user", seq: 1, message_id: "u", payload: { session_id: "side", display_text: prompt } };
        const answer = { event_name: "message.assistant", seq: 2, message_id: "a", payload: {
          session_id: "side", display_text: "选一个：\n[[hatch_widget:widget-1]]", status: "completed", reply_to_message_id: "u",
          widgets: [{ widget_id: "widget-1", kind: "option", data: { options: ["橙色", "蓝色"] } }],
        } };
        return { chat_events: [user, answer, ...(reads < 4 ? [] : [
          { event_name: "delta.presentation", seq: 3, payload: { session_id: "side", role: "assistant",
            kind: "image", data: { images: [{ path: "sandbox://" + path }] } } },
        ])] };
      }),
    };
    const image = vi.fn(); const text = vi.fn(); const wait = vi.fn(async () => {});
    expect(await runMuseChat(rpc, prompt, new AbortController().signal, text, wait, { expectsImage: true, onImage: image }))
      .toBe("选一个：\n\n1. 橙色\n2. 蓝色");
    expect(wait).toHaveBeenCalledWith(2500, expect.anything());
    expect(text).not.toHaveBeenCalledWith(expect.stringContaining("hatch_widget"));
    expect(image).toHaveBeenCalledWith("data:image/png;base64," + btoa(String.fromCharCode(...bytes)));
    expect(rpc.raw).toHaveBeenCalledOnce();
  });
});
