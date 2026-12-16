import { json, matchesKey } from "./http";
import { MAX_MEDIA_BYTES } from "./managed/media";

export const OPENCHAT_MEDIA_PAGE = "/v1/media";
export const OPENCHAT_MEDIA_CONTENT = OPENCHAT_MEDIA_PAGE + "/content";
export const OPENCHAT_ORIGIN_HEADER = "X-Muse-Chat-Origin";
const mediaTTL = 15 * 60;
const chunkSize = 512 * 1024;
const maxEntries = 4;
const tokenShape = /^([0-9]{10})\.([a-f0-9-]{36})\.([a-f0-9]{64})$/;
const encoder = new TextEncoder();
const signingKeyShape = /^mchat_[A-Za-z0-9_-]{43}$/;

function unixTime() {
  return Math.floor(Date.now() / 1000);
}

async function sign(id: string, expires: string, secret: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode("openchat-video:" + expires + "." + id)));
  return Array.from(mac, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function videoAccessToken(request: Request) {
  const header = request.headers.get("Authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}

/** Reject unsigned probes at the edge. The independently random ID and stored expiry
 * are still required even for someone who knows the deployment's chat Key. */
export async function verifyVideoAccess(token: string, secret: string): Promise<string | null> {
  const match = tokenShape.exec(token);
  if (!match || !signingKeyShape.test(secret)) return null;
  const [, expiry, id, signature] = match;
  const now = unixTime();
  if (Number(expiry) <= now || Number(expiry) > now + mediaTTL) return null;
  return await matchesKey(signature, await sign(id, expiry, secret)) ? id : null;
}

export function chatLinkOrigin(request: Request) {
  const url = new URL(request.url);
  return url.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ? url.origin : "";
}

/** Do not include signed download credentials when forwarding a transcript back to Muse. */
export function omitOpenChatMediaLinks(text: string) {
  return text.replace(/https?:\/\/[^\s()<>"']+\/v1\/media#[0-9]{10}\.[a-f0-9-]{36}\.[a-f0-9]{64}\b/gi, "视频链接已省略");
}

export function videoUnavailable() {
  return json({ error: "video_unavailable" }, 404);
}

/** Bounded, temporary video copies in the existing SQLite object; no public files or new bindings. */
export class OpenChatVideos {
  constructor(private readonly storage: DurableObjectStorage) {
    const sql = storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS openchat_videos (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, size INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS openchat_video_chunks (id TEXT NOT NULL, part INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(id,part))");
  }

  async publish(bytes: Uint8Array, secret: string, origin: string) {
    if (!origin || !signingKeyShape.test(secret) || !bytes.length || bytes.length > MAX_MEDIA_BYTES) return null;
    const id = crypto.randomUUID();
    const expires = unixTime() + mediaTTL;
    const token = expires + "." + id + "." + await sign(id, String(expires), secret);
    const stored = this.storage.transactionSync(() => {
      const sql = this.storage.sql;
      this.removeExpired(unixTime());
      const count = sql.exec<{ total: number }>("SELECT COUNT(*) AS total FROM openchat_videos").one().total;
      if (count >= maxEntries) return false;
      sql.exec("INSERT INTO openchat_videos VALUES (?,?,?)", id, expires, bytes.length);
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        sql.exec("INSERT INTO openchat_video_chunks VALUES (?,?,?)", id, offset / chunkSize,
          bytes.slice(offset, offset + chunkSize).buffer as ArrayBuffer);
      }
      return true;
    });
    return stored ? origin + OPENCHAT_MEDIA_PAGE + "#" + token : null;
  }

  /** Piggyback on the existing watchdog; never create media storage on an unused coordinator. */
  static pruneExisting(storage: DurableObjectStorage) {
    if (storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='openchat_videos'").toArray().length) {
      storage.transactionSync(() => new OpenChatVideos(storage).removeExpired(unixTime()));
    }
  }

  private removeExpired(now: number) {
    const sql = this.storage.sql;
    sql.exec("DELETE FROM openchat_video_chunks WHERE id IN (SELECT id FROM openchat_videos WHERE expires<=?)", now);
    sql.exec("DELETE FROM openchat_videos WHERE expires<=?", now);
  }

  response(id: string): Response {
    const sql = this.storage.sql;
    const entry = sql.exec<{ size: number }>("SELECT size FROM openchat_videos WHERE id=? AND expires>?", id, unixTime()).toArray()[0];
    if (!entry) return videoUnavailable();
    const parts = sql.exec<{ data: ArrayBuffer }>("SELECT data FROM openchat_video_chunks WHERE id=? ORDER BY part", id).toArray();
    if (parts.reduce((count, part) => count + part.data.byteLength, 0) !== entry.size) return videoUnavailable();
    return new Response(new Blob(parts.map(part => part.data)), { headers: {
      "Content-Type": "video/mp4", "Content-Length": String(entry.size),
      "Content-Disposition": 'attachment; filename="muse-video.mp4"', "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    } });
  }
}

/** A fragment capability stays out of HTTP URLs and logs; the page fetches with a header. */
export function openChatVideoPage(): Response {
  const nonce = crypto.randomUUID();
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Muse 视频</title>
<style nonce="${nonce}">body{font:16px system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#172235}
video{width:100%;border-radius:.7rem;background:#111}
a{display:inline-block;margin-top:1rem;color:#174ea6}[hidden]{display:none!important}</style>
<main><h1>Muse 视频</h1><p id="status" role="status">正在加载视频…</p>
<video id="player" controls playsinline hidden></video><a id="download" download="muse-video.mp4" hidden>下载 MP4</a></main>
<script nonce="${nonce}">
const statusText = document.getElementById("status");
const player = document.getElementById("player");
const download = document.getElementById("download");
const token = location.hash.slice(1);
if (token) history.replaceState(null, "", location.pathname);
async function load() {
  if (!${tokenShape}.test(token)) throw Error("unavailable");
  const response = await fetch(${JSON.stringify(OPENCHAT_MEDIA_CONTENT)}, {
    headers: {Authorization: "Bearer " + token}, cache: "no-store", credentials: "omit",
  });
  if (!response.ok) throw Error("unavailable");
  const object = URL.createObjectURL(await response.blob());
  player.src = object;
  download.href = object;
  player.hidden = download.hidden = false;
  statusText.textContent = "可直接播放，也可以下载。";
}
load().catch(() => { statusText.textContent = "视频链接已过期或不可用，请回到 OpenChat 重新打开链接。"; });
</script></html>`, { headers: {
    "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; media-src blob:; base-uri 'none'; frame-ancestors 'none'`,
  } });
}
