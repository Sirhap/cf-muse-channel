import { bytesToBase64, imageMimeForExtension, MAX_MEDIA_BYTES, normalizeAllowedSandboxPath,
  presentationMedia, readSandboxFile, sniffExtension } from "./managed/media";
import { object, string } from "./managed/protocol";
import type { MuseRpc } from "./noise";

type HistoryRow = Record<string, unknown> & { seq: number };
type ImageRpc = Pick<MuseRpc, "call"> & Partial<Pick<MuseRpc, "raw">>;
const MAX_IMAGES = 4;

// A chat key is not a workspace browser. Only serve Muse-generated raster files,
// never a URL, a [[FILE:...]] instruction, or a path copied from message text.
function generatedImage(path: string): boolean {
  return /^workspace\/imagine_media\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,230}\.(?:png|jpe?g|webp|gif)$/i.test(path)
    && path.startsWith("workspace/imagine_media/") && normalizeAllowedSandboxPath(path) === path;
}

/** Read only structured presentations after the sole verified input of a fresh, session-scoped history. */
export function museImagePaths(rows: readonly HistoryRow[], session: string, anchorSeq: number,
  accepted: ReadonlySet<string>): string[] {
  const latest = new Map<string | number, Record<string, unknown>>();
  for (const row of rows) {
    if (row.seq <= anchorSeq || row.event_name !== "delta.presentation") continue;
    const payload = object(row.payload);
    if ([row.session_id, payload.session_id].some(id => id != null && id !== session)) continue;
    if ([row.role, payload.role].some(role => role != null && role !== "assistant")) continue;
    // A presentation has its own message_id, not necessarily the assistant's.
    // Where Muse supplies reply links they must all belong to this turn.
    const parents = [row.reply_to_message_id, payload.reply_to_message_id,
      row.parent_message_id, payload.parent_message_id];
    if (parents.some(id => id != null && id !== "" && !accepted.has(string(id)))) continue;
    latest.set(string(payload.id) || string(row.message_id) || row.seq, payload);
  }

  const paths = new Set<string>();
  for (const payload of latest.values()) {
    if (payload.kind !== "image") continue;
    for (const path of presentationMedia(payload)) {
      if (generatedImage(path)) paths.add(path);
      if (paths.size === MAX_IMAGES) return [...paths];
    }
  }
  return [...paths];
}

/** Return OpenChat data URIs, sharing a single 6 MiB raw-byte budget across the entire reply. */
export async function readMuseImages(rpc: ImageRpc, paths: readonly string[], signal: AbortSignal, byteLimit = MAX_MEDIA_BYTES): Promise<string[]> {
  signal.throwIfAborted();
  if (!rpc.raw) return [];
  const images: string[] = [];
  let remaining = Math.min(byteLimit, MAX_MEDIA_BYTES);
  for (const path of new Set(paths.slice(0, MAX_IMAGES))) {
    if (!generatedImage(path) || !remaining) continue;
    try {
      const { bytes } = await readSandboxFile(async operation => {
        signal.throwIfAborted();
        // The shared Range reader only uses call and raw, on the same already-open Muse connection.
        const result = await operation(rpc as MuseRpc);
        signal.throwIfAborted();
        const stat = object(result);
        // Charge at /fs/stat, before allocation or any /media/raw request, even on partial failure.
        if (stat.kind === "file" && typeof stat.size === "number" && Number.isSafeInteger(stat.size) && stat.size > 0) {
          if (stat.size > remaining) throw new Error("media_too_large");
          remaining -= stat.size;
        }
        return result;
      }, path);
      const mime = imageMimeForExtension(sniffExtension(bytes));
      if (mime && mime === imageMimeForExtension(path.split(".").at(-1)!)) {
        images.push("data:" + mime + ";base64," + bytesToBase64(bytes));
      }
    } catch {
      // A missing or unreadable attachment must not discard the text or expose upstream diagnostics.
      signal.throwIfAborted();
    }
  }
  return images;
}
