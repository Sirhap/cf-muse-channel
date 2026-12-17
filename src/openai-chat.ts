import { authorized, json } from "./http";
import { object, string } from "./managed/protocol";
import type { MuseRpc } from "./noise";
import { formatMuseAssistantText } from "./openai-muse-widgets";
import { OPENCHAT_ORIGIN_HEADER, chatLinkOrigin, omitOpenChatMediaLinks } from "./openchat-media-links";
import { museVideoPaths, readMuseVideo } from "./openai-muse-videos";
import { ChatImageInputError, MAX_CHAT_IMAGE_BYTES, isChatImagePart, parseChatInputImages, type ChatInputImage } from "./openai-chat-input-images";
import { verifyIssuedOpenChatKey } from "./openchat-keys";
import { museImagePaths, readMuseImages } from "./openai-muse-images";

type ChatBindings = {
  MUSE_CHAT_API_KEY?: string; DEMO_KEY?: string; MANAGED_DEMO_KEY?: string; MUSE_ADMIN_KEY?: string;
};

export const IOS_CHAT_PATH = "/internal/openai-chat";
export const CHAT_BASE_PATH = "/v1";
export const CHAT_MODELS = CHAT_BASE_PATH + "/models";
export const CHAT_COMPLETIONS = CHAT_BASE_PATH + "/chat/completions";
export const CHAT_MODEL = "muse";
const VISION_MODEL = "muse-vision";
const INPUT_LIMIT = 48 * 1024;
const VISION_WIRE_LIMIT = 2 * 1024 * 1024;
const OUTPUT_LIMIT = 64 * 1024;
const encoder = new TextEncoder();
// OpenChat Connect sends this auxiliary request alongside the first real message.
const OPENCHAT_TITLE_PROMPT = "Generate a concise chat title of 2 to 6 words that captures the user's message. "
  + "Reply with only the title. Do not use quotation marks, trailing punctuation, prefixes like \"Title:\", or explanations.";

export function chatError(status: number, code: string, message: string, headers?: HeadersInit) {
  const response = json({ error: { message, type: status === 401 ? "authentication_error"
    : status === 429 ? "rate_limit_error" : status >= 500 ? "api_error" : "invalid_request_error", code } }, status);
  new Headers(headers).forEach((value, name) => response.headers.set(name, value));
  return response;
}

/** Deliberately incompatible with relay/admin keys; disabled until a distinct secret is installed. */
export function chatKey(env: ChatBindings): string {
  const key = env.MUSE_CHAT_API_KEY ?? "";
  return /^mchat_[A-Za-z0-9_-]{43}$/.test(key)
    && ![env.DEMO_KEY, env.MANAGED_DEMO_KEY, env.MUSE_ADMIN_KEY].includes(key) ? key : "";
}

export async function routeOpenAiChat(request: Request, env: Env,
  dispatch: (request: Request) => Promise<Response>): Promise<Response> {
  const url = new URL(request.url);
  const key = chatKey(env);
  if (!key || url.search) return chatError(404, "not_found", "Chat API unavailable.");
  const auth = request.headers.get("Authorization") ?? "";
  const candidate = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const configured = await authorized(request, key);
  if (!configured && !await verifyIssuedOpenChatKey(candidate, key)) {
    return chatError(401, "invalid_api_key", "Invalid chat key.");
  }
  if (url.pathname === CHAT_MODELS && request.method === "GET") {
    if (!configured) {
      try {
        const response = await dispatch(new Request("https://internal" + IOS_CHAT_PATH, {
          method: "HEAD", headers: { Authorization: "Bearer " + candidate },
        }));
        if (response.status === 401) return chatError(401, "invalid_api_key", "Invalid chat key.");
        if (response.status !== 204) return chatError(502, "muse_unavailable", "Muse could not verify this key.");
      } catch {
        return chatError(502, "muse_unavailable", "Muse could not verify this key.");
      }
    }
    // OpenChat infers capabilities from the model name when these fields are absent.
    return json({ object: "list", data: [CHAT_MODEL, VISION_MODEL].map(id => ({
      id, object: "model", owned_by: "muse", created: 0,
      architecture: { input_modalities: id === VISION_MODEL ? ["text", "image"] : ["text"],
        output_modalities: ["text", "image"] },
      supported_parameters: ["stream", "modalities"],
    })) });
  }
  if (url.pathname !== CHAT_COMPLETIONS || request.method !== "POST") {
    return chatError(405, "method_not_allowed", "Method not allowed.");
  }
  if (!request.body || !/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) {
    return chatError(415, "json_required", "Send a JSON request body.");
  }
  try {
    // Forward a stream body, not replayable bytes: the DO transport must not retry a chat submission.
    return await dispatch(new Request("https://internal" + IOS_CHAT_PATH, {
      method: "POST", body: request.body, signal: request.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + candidate,
        [OPENCHAT_ORIGIN_HEADER]: chatLinkOrigin(request) },
    }));
  } catch {
    return chatError(502, "muse_unavailable", "Muse could not complete this request.");
  }
}

class ChatInputError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

interface ChatInput {
  model: typeof CHAT_MODEL | typeof VISION_MODEL;
  prompt: string;
  images: ChatInputImage[];
  stream: boolean;
  localTitle?: string;
  expectsImage: boolean;
  expectsVideo: boolean;
}

function asksForImage(text: string): boolean {
  return /(?:生成|画|绘制|做|制作|给我|帮我)[^。！？\n]{0,16}(?:图片|图像|插画|海报|一幅图|一张图)|\b(?:generat(?:e|ing)|creat(?:e|ing)|draw|illustrate|make)\b[^.!?\n]{0,80}\b(?:images?|pictures?|illustrations?|photos?|posters?)\b/i.test(text);
}

function asksForVideo(text: string): boolean {
  return /(?:生成|制作|做|给我|帮我|导出)[^。！？\n]{0,16}(?:视频|影片|动画短片|短视频|MP4)|\b(?:generat(?:e|ing)|creat(?:e|ing)|mak(?:e|ing)|export)[^.!?\n]{0,72}\b(?:video|mp4|movie|animated clip)\b/i.test(text);
}

function openChatTitle(messages: Array<{ role: string; text: string }>): string | undefined {
  if (messages.length !== 2 || messages[0].role !== "system" || messages[1].role !== "user"
      || messages[0].text.trim().replace(/\s+/g, " ") !== OPENCHAT_TITLE_PROMPT) return undefined;
  const text = messages[1].text.trim().replace(/\s+/g, " ")
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, "");
  const words = text.split(" ").slice(0, 6).join(" ");
  return Array.from(words).slice(0, 28).join("").replace(/[\p{P}\s]+$/u, "") || "新对话";
}

export async function readChatInput(request: Request): Promise<ChatInput> {
  const reader = request.body?.getReader();
  if (!reader) throw new ChatInputError(400, "invalid_request", "Expected a JSON body.");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let bytes = 0, source = "";
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > VISION_WIRE_LIMIT) {
        await reader.cancel().catch(() => {});
        throw new ChatInputError(413, "input_too_large", "请求太大，请压缩图片或减少历史消息。");
      }
      source += decoder.decode(next.value, { stream: true });
    }
    source += decoder.decode();
  } catch (error) {
    if (error instanceof ChatInputError) throw error;
    throw new ChatInputError(400, "invalid_request", "Invalid UTF-8 or incomplete request body.");
  } finally { reader.releaseLock(); }
  let parsed: unknown;
  try { parsed = JSON.parse(source); }
  catch { throw new ChatInputError(400, "invalid_json", "Invalid JSON body."); }
  const data = object(parsed);
  if (data.model !== CHAT_MODEL && data.model !== VISION_MODEL) {
    throw new ChatInputError(404, "model_not_found", "请选择 muse 或 muse-vision。");
  }
  const model = data.model;
  if (model === CHAT_MODEL && bytes > INPUT_LIMIT) {
    throw new ChatInputError(413, "input_too_large", "Chat history exceeds 48 KiB.");
  }
  if (data.tools !== undefined && (!Array.isArray(data.tools) || data.tools.length)
      || data.functions !== undefined || (data.tool_choice !== undefined && data.tool_choice !== "none")) {
    throw new ChatInputError(400, "tools_not_supported", "Turn off client tools and use text chat.");
  }
  if ((data.n !== undefined && data.n !== 1) || (data.stream !== undefined && typeof data.stream !== "boolean")
      || (data.modalities !== undefined && (!Array.isArray(data.modalities)
        || !data.modalities.includes("text") || new Set(data.modalities).size !== data.modalities.length
        || !data.modalities.every(modality => modality === "text" || modality === "image")))) {
    throw new ChatInputError(400, "unsupported_option", "Only a single text response with optional generated images is supported.");
  }
  const input = data.messages;
  if (!Array.isArray(input) || input.length < 1 || input.length > 80) {
    throw new ChatInputError(400, "invalid_messages", "Send 1–80 text messages ending in a user message.");
  }
  const imageParts: unknown[] = [];
  const messages = input.map((value: unknown) => {
    const message = object(value);
    const role = string(message.role);
    if (!["system", "developer", "user", "assistant"].includes(role)
        || message.tool_calls !== undefined || message.function_call !== undefined) {
      throw new ChatInputError(400, "text_only", "只支持聊天内容，不支持客户端工具或工具结果。");
    }
    let text = typeof message.content === "string" ? message.content : "";
    if (Array.isArray(message.content)) {
      const pieces: string[] = [];
      const first = imageParts.length;
      let hasText = false;
      for (const part of message.content) {
        const block = object(part);
        if (block.type === "text" && typeof block.text === "string") {
          pieces.push(block.text);
          hasText ||= Boolean(block.text.trim());
        } else if (model === VISION_MODEL && isChatImagePart(part) && (role === "user" || role === "assistant")) {
          imageParts.push(part);
          pieces.push("[附图 " + imageParts.length + "]");
        } else {
          throw new ChatInputError(400, "text_only", "请用 muse-vision 发送图片；暂不支持文件、音频或其他附件。");
        }
      }
      if (imageParts.length > first && !hasText && role === "user") {
        pieces.push("请查看附图。");
      }
      text = pieces.join("\n");
    }
    if (!text.trim()) throw new ChatInputError(400, "text_only", "消息内容不能为空。");
    return { role, text };
  });
  const images = parseChatInputImages(imageParts);
  if (messages.at(-1)?.role !== "user") {
    throw new ChatInputError(400, "invalid_messages", "The last message must be a user message.");
  }
  const localTitle = openChatTitle(messages);
  // Client-only Skills and system prompts cannot change the private Muse agent's instructions.
  const transcript = messages.filter(message => message.role === "user" || message.role === "assistant")
    .map(message => {
      const text = omitOpenChatMediaLinks(message.text);
      return { ...message, text: message.role === "assistant" ? formatMuseAssistantText(text) : text };
    });
  // Native clients usually resend their transcript, not a stable conversation ID. Don't use a
  // common first message, app key, or user-supplied identifier to attach them to another session.
  const prompt = transcript.length === 1 ? transcript[0].text :
    "This is a private text chat transcript, supplied for context. Answer the final user message only.\n"
    + JSON.stringify(transcript);
  if (encoder.encode(prompt).length > INPUT_LIMIT) {
    throw new ChatInputError(413, "input_too_large", "Chat history exceeds 48 KiB.");
  }
  const lastText = messages.at(-1)!.text;
  return { model, prompt, images, stream: data.stream === true, localTitle, expectsVideo: asksForVideo(lastText), expectsImage: asksForImage(lastText) };
}

const DONE = new Set(["completed", "complete", "succeeded"]);
const FAILED = new Set(["failed", "error", "cancelled", "canceled"]);
type HistoryRow = Record<string, unknown> & { seq: number };
type ChatRpc = Pick<MuseRpc, "call" | "open"> & Partial<Pick<MuseRpc, "raw" | "subscribe">>;
export interface MuseOutputOptions {
  inputImages?: readonly ChatInputImage[];
  outputImageByteLimit?: number;
  expectsImage?: boolean;
  expectsVideo?: boolean;
  onImage?: (dataUrl: string) => void;
  publishVideo?: (bytes: Uint8Array) => Promise<string | null>;
}

function historyRows(response: unknown, session: string): HistoryRow[] {
  const events = object(response).chat_events;
  if (!Array.isArray(events) || events.length > 100) throw new Error("chat_history_invalid");
  return events.map(object).filter((row): row is HistoryRow => typeof row.seq === "number"
    && Number.isSafeInteger(row.seq) && row.seq >= 0
    && (!object(row.payload).session_id || object(row.payload).session_id === session))
    .sort((a, b) => a.seq - b.seq);
}

function messageId(row: HistoryRow) {
  return string(row.message_id) || string(object(row.payload).message_id);
}

function turnReply(rows: HistoryRow[], baseline: number, node: string, prompt: string, session: string) {
  const users = rows.filter(row => row.seq > baseline && row.event_name === "message.user");
  const anchor = users[0];
  if (!anchor) return null;
  const input = object(anchor.payload);
  const device = string(object(input.metadata).client_device_id) || string(object(input.chat_context).device_id);
  if (device ? device !== node : (input.display_text ?? anchor.display_text ?? input.content) !== prompt) return null;
  // Do not bridge another user input or proactive message, even on a newly created side chat.
  if (users.length > 1) throw new Error("chat_session_changed");
  const latest = new Map<string | number, HistoryRow>();
  const accepted = new Set([messageId(anchor)].filter(Boolean));
  for (const row of rows) {
    if (row.seq <= anchor.seq || row.event_name !== "message.assistant") continue;
    const p = object(row.payload);
    const id = messageId(row);
    if (p.role && p.role !== "assistant") continue;
    const parents = [row.reply_to_message_id, p.reply_to_message_id, row.parent_message_id, p.parent_message_id]
      .map(string).filter(Boolean);
    if (parents.some(parent => parent === id || !accepted.has(parent))) continue;
    if (id) accepted.add(id);
    latest.set(id || row.seq, row);
  }
  const images = museImagePaths(rows, session, anchor.seq, accepted);
  const videos = museVideoPaths(rows, session, anchor.seq, accepted);
  const row = [...latest.values()].at(-1);
  if (!row) return images.length || videos.length ? { text: "", widgets: undefined, id: "", complete: true, images, videos } : null;
  const p = object(row.payload);
  if (FAILED.has(string(p.status))) throw new Error("chat_muse_failed");
  if (p.display_text_ready === false) return null;
  const text = string(p.display_text) || string(row.display_text);
  if (encoder.encode(text).length > OUTPUT_LIMIT) throw new Error("chat_output_too_large");
  return { text, widgets: p.widgets ?? object(p.message).widgets, id: messageId(row) || String(row.seq),
    complete: DONE.has(string(p.status)), images, videos };
}

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const CHAT_WAKE_EVENTS = new Set(["delta.message_start", "delta.message_done", "delta.presentation",
  "message.assistant", "sessions.updated"]);

/** Live events only advance an authenticated history read; never relay event payloads to the app. */
function chatHistoryWake(rpc: ChatRpc, session: string, signal: AbortSignal, wait: typeof delay) {
  let budget = rpc.subscribe ? 12 : 0, pending = false, active = true, nextWake = 0;
  let wake: (() => void) | undefined;
  // The caller owns a dedicated RPC socket and closes it when the turn finishes.
  void rpc.subscribe?.("/chat/subscribe", { session_id: session, capabilities: ["chat_cancel", "delta_stream"] }, event => {
    const row = object(event), now = Date.now();
    if (!active || signal.aborted || !budget || now < nextWake || pending
        || object(row.payload).session_id !== session || !CHAT_WAKE_EVENTS.has(string(row.event))) return;
    pending = true;
    wake?.();
  }).catch(() => { /* Older Muse transports can still use bounded history polling. */ });

  return {
    async wait(ms: number) {
      signal.throwIfAborted();
      if (!pending && !budget) { await wait(ms, signal); return false; }
      if (!pending) {
        const timer = new AbortController();
        const abort = () => timer.abort();
        signal.addEventListener("abort", abort, { once: true });
        wake = abort;
        try { await wait(ms, timer.signal); }
        catch (error) { if (!pending) throw error; }
        finally { wake = undefined; signal.removeEventListener("abort", abort); }
        signal.throwIfAborted();
      }
      if (!pending) return false;
      pending = false;
      budget--;
      nextWake = Date.now() + 500;
      return true;
    },
    stop() { active = false; },
  };
}

/** One Muse side session per request, no client-supplied session or RPC path, no replay after send. */
export async function runMuseChat(rpc: ChatRpc, prompt: string, signal: AbortSignal,
  onText: (text: string) => void, wait = delay, options: MuseOutputOptions = {}): Promise<string> {
  signal.throwIfAborted();
  const started = object(await rpc.call("/session/start", 0, "POST", {
    method: "/api/session/start", params: { origin: "fresh", lifecycle: "persistent", title: "CF iOS chat" },
  }, 10_000));
  const session = string(started.session_id);
  if (!session || session.length > 256) throw new Error("chat_session_unavailable");
  const id = encodeURIComponent(session);
  const history = async () => {
    signal.throwIfAborted();
    return historyRows(await rpc.call("/chat/history?session_id=" + id + "&limit=100", 0, "GET", undefined, 8_000), session);
  };
  const baseline = (await history()).at(-1)?.seq ?? -1;
  let sent = false, settled = false, output = "", outputId = "";
  let imageDeadline: number | undefined, videoDeadline: number | undefined;
  const awaitVideo = Boolean(options.expectsVideo && options.publishVideo);
  const node = "cf-ios-" + crypto.randomUUID();
  const wake = chatHistoryWake(rpc, session, signal, wait);
  try {
    signal.throwIfAborted();
    sent = true;
    await rpc.open("/chat/stream", 0, "POST", {
      session_id: session, node_id: node, capabilities: {}, output_modality: "text",
      items: [{ type: "text", text: prompt }, ...(options.inputImages ?? [])],
    });
    // The send stream carries an acknowledgement, not threaded assistant deltas. Read only
    // this new session. Never treat a completed progress message as a completed turn.
    for (let attempt = 0; attempt < (awaitVideo ? 46 : options.expectsImage ? 33 : 24); attempt++) {
      const reply = turnReply(await history(), baseline, node, prompt, session);
      if (reply?.complete && (reply.text.trim() || reply.images.length || reply.videos.length)) {
        const raw = object(await rpc.call("/api/session/list/" + id, 0, "GET", undefined, 8_000));
        signal.throwIfAborted();
        const details = object(raw.session);
        const reported = string(raw.session_id) || string(details.session_id) || string(details.id);
        if (reported && reported !== session) throw new Error("chat_session_changed");
        const state = string(raw.status) || string(details.status);
        if (FAILED.has(state)) throw new Error("chat_muse_failed");
        if (DONE.has(state)) {
          const final = turnReply(await history(), baseline, node, prompt, session);
          if (final?.complete && (final.text.trim() || final.images.length || final.videos.length)) {
            imageDeadline ??= Date.now() + 23_000;
            videoDeadline ??= Date.now() + 55_000;
            if ((options.expectsImage && !final.images.length && Date.now() < imageDeadline)
                || (awaitVideo && !final.videos.length && Date.now() < videoDeadline)) {
              if (await wake.wait(2_500)) attempt--;
              continue;
            }
            const images = final.images.length && options.onImage ? await readMuseImages(rpc, final.images, signal, options.outputImageByteLimit) : [];
            const clean = formatMuseAssistantText(final.text, final.widgets, true)
              .replace(/\[([^\]\n]+)\]\(sandbox:\/\/workspace\/imagine_media\/[A-Za-z0-9_.-]+\.mp4\)/gi, "$1");
            const paragraphs = clean ? [clean] : [];
            if (!images.length && (options.expectsImage || final.images.length)) paragraphs.push("这次没有收到可显示的图片。");
            if (options.expectsVideo || final.videos.length) {
              let link: string | null = null;
              let hadVideo = false;
              try {
                if (options.publishVideo && final.videos.length) {
                  const video = await readMuseVideo(rpc, final.videos, signal);
                  if (video) {
                    hadVideo = true;
                    link = await options.publishVideo(video);
                  }
                }
              } catch { signal.throwIfAborted(); }
              paragraphs.push(link ? "[打开或下载 Muse 视频（短期链接）](" + link + ")"
                : hadVideo ? "视频已生成，但暂时无法创建分享链接，请稍后重试。" : "这次没有收到可播放的视频。");
            }
            const text = paragraphs.join("\n\n");
            if (encoder.encode(text).length > OUTPUT_LIMIT) throw new Error("chat_output_too_large");
            if (output && (outputId !== final.id || !text.startsWith(output))) throw new Error("chat_output_changed");
            onText(text.slice(output.length));
            for (const image of images) options.onImage?.(image);
            settled = true;
            return text;
          }
        }
      } else if (!options.expectsImage && !awaitVideo && reply?.text && (!output || reply.id === outputId)) {
        // Hold markup from the first "[" until final, including a partially arrived widget token.
        const safePrefix = reply.text.split("[", 1)[0].trimEnd();
        if (safePrefix.startsWith(output)) {
          onText(safePrefix.slice(output.length));
          output = safePrefix;
          outputId = reply.id;
        }
      }
      if (await wake.wait(attempt < 4 ? 1_000 : 3_000)) attempt--;
    }
    throw new Error("chat_timeout");
  } finally {
    wake.stop();
    if (sent && !settled) {
      // Best effort only, scoped to the side session created above. Do not retry the chat.
      await rpc.call("/chat/cancel", 0, "POST", { session_id: session }, 3_000).catch(() => {});
    }
  }
}

type RunChat = (prompt: string, signal: AbortSignal, onText: (text: string) => void,
  options: MuseOutputOptions) => Promise<string>;
type Admission = (() => void) | { rateLimited: true; retrySeconds: number } | null;
const imagePart = (url: string) => ({ type: "image_url", image_url: { url } });

/** One running chat, with bounded FIFO waiting. A disconnected waiter never starts a Muse turn. */
export class ChatQueue {
  private running = false;
  private readonly waiters: Array<{ signal: AbortSignal; finish: (granted: boolean) => void }> = [];

  constructor(private readonly waitMs = 22_000, private readonly waitingLimit = 2) {}

  acquire(signal: AbortSignal): Promise<(() => void) | null> {
    if (signal.aborted) return Promise.resolve(null);
    if (!this.running) {
      this.running = true;
      return Promise.resolve(this.releaseSlot());
    }
    if (this.waiters.length >= this.waitingLimit) return Promise.resolve(null);
    return new Promise(resolve => {
      const abort = () => waiter.finish(false);
      const timer = setTimeout(abort, this.waitMs);
      const waiter = { signal, finish: (granted: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(granted ? this.releaseSlot() : null);
      } };
      this.waiters.push(waiter);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private releaseSlot(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.waiters.length) {
        const next = this.waiters.shift()!;
        if (!next.signal.aborted) { next.finish(true); return; }
        next.finish(false);
      }
      this.running = false;
    };
  }
}

export async function serveChat(request: Request, run: RunChat,
  admit: (signal: AbortSignal) => Admission | Promise<Admission> = () => () => {}): Promise<Response> {
  let input: ChatInput;
  try { input = await readChatInput(request); }
  catch (error) {
    return error instanceof ChatInputError || error instanceof ChatImageInputError
      ? chatError(error.status, error.code, error.message) : chatError(400, "invalid_request", "Invalid chat request.");
  }
  if (request.signal.aborted) return chatError(408, "request_cancelled", "Request was cancelled.");
  // Titles never reach the Muse connection or admission counter. Keep the wire format identical.
  const release = input.localTitle === undefined ? await admit(request.signal) : () => {};
  if (request.signal.aborted) {
    if (typeof release === "function") release();
    return chatError(408, "request_cancelled", "Request was cancelled.");
  }
  if (!release) return chatError(429, "chat_busy", "Muse chat is busy. Try again shortly.", { "Retry-After": "10" });
  if (typeof release !== "function") {
    return chatError(429, "chat_rate_limit", "Chat limit reached. Please wait before retrying.",
      { "Retry-After": String(release.retrySeconds) });
  }
  const runText: RunChat = input.localTitle === undefined ? run : async (_prompt, _signal, onText) => {
    const title = input.localTitle!;
    onText(title);
    return title;
  };
  const base = { id: "chatcmpl-" + crypto.randomUUID(), created: Math.floor(Date.now() / 1000), model: input.model };
  const operation = new AbortController();
  const abort = () => operation.abort();
  request.signal.addEventListener("abort", abort, { once: true });
  if (request.signal.aborted) abort();
  const timeout = setTimeout(abort, input.expectsVideo ? 145_000 : input.expectsImage ? 110_000 : 80_000);
  const finish = () => { clearTimeout(timeout); request.signal.removeEventListener("abort", abort); };
  const outputOptions: MuseOutputOptions = {
    inputImages: input.images, expectsImage: input.expectsImage, expectsVideo: input.expectsVideo,
    outputImageByteLimit: input.model === VISION_MODEL ? MAX_CHAT_IMAGE_BYTES : undefined,
  };
  if (!input.stream) {
    try {
      const images: ReturnType<typeof imagePart>[] = [];
      const content = await runText(input.prompt, operation.signal, () => {}, {
        ...outputOptions, onImage: url => images.push(imagePart(url)),
      });
      return json({ ...base, object: "chat.completion", choices: [
        { index: 0, message: { role: "assistant", content, ...(images.length ? { images } : {}) }, finish_reason: "stop" },
      ] });
    } catch {
      return operation.signal.aborted ? chatError(504, "muse_timeout", "Muse chat did not complete in time.")
        : chatError(502, "muse_unavailable", "Muse could not complete this request.");
    } finally { finish(); release(); }
  }
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sse = (value: unknown) => {
        if (!cancelled) controller.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"));
      };
      const chunk = (delta: Record<string, unknown>, reason: string | null = null) => sse({
        ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }],
      });
      // Side chats can be quiet until a history poll sees text. SSE comments keep the transport open.
      const keepalive = setInterval(() => {
        if (!cancelled) controller.enqueue(encoder.encode(": waiting for Muse\n\n"));
      }, 8_000);
      try {
        chunk({ role: "assistant", content: "" });
        await runText(input.prompt, operation.signal, text => { if (text) chunk({ content: text }); }, {
          ...outputOptions, onImage: url => chunk({ images: [imagePart(url)] }),
        });
        if (!cancelled) {
          chunk({}, "stop");
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        }
      } catch {
        // OpenChat ignores an error-only SSE payload and treats EOF as success. Include a visible
        // notice on the same failure frame, without a stop signal, a retry, or upstream details.
        const timedOut = operation.signal.aborted;
        const notice = timedOut ? "Muse 回复超时，未收到完整结果。" : "Muse 回复中断，未收到完整结果。";
        sse({
          ...base, object: "chat.completion.chunk",
          choices: [{ index: 0, delta: { content: "\n\n> " + notice }, finish_reason: null }],
          error: { message: timedOut ? "Muse chat did not complete in time." : "Muse could not complete this request.",
            type: "api_error", code: timedOut ? "muse_timeout" : "muse_unavailable" },
        });
      } finally { clearInterval(keepalive); finish(); release(); if (!cancelled) controller.close(); }
    },
    cancel() { cancelled = true; abort(); finish(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" } });
}
