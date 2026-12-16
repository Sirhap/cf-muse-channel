import { normalizeAllowedSandboxPath, readSandboxFile } from "./managed/media";
import { object, string } from "./managed/protocol";
import type { MuseRpc } from "./noise";

export const MUSE_VIDEO_MIME = "video/mp4";
type HistoryRow = Record<string, unknown> & { seq: number };
type VideoRpc = Pick<MuseRpc, "call"> & Partial<Pick<MuseRpc, "raw">>;

function generatedVideo(path: string): boolean {
  return /^workspace\/imagine_media\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,230}\.[Mm][Pp]4$/.test(path)
    && normalizeAllowedSandboxPath(path) === path;
}

/** Select one generated MP4 from the latest revisions in this session's verified turn. */
export function museVideoPaths(rows: readonly HistoryRow[],
                               session: string,
                               anchorSeq: number,
                               accepted: ReadonlySet<string>): string[] {
  const latest = new Map<string | number, HistoryRow>();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || row.seq <= anchorSeq || row.event_name !== "delta.presentation") continue;
    const payload = object(row.payload);
    if ([row.session_id, payload.session_id].some(id => id != null && id !== session)) continue;
    if ([row.role, payload.role].some(role => role != null && role !== "assistant")) continue;
    // Presentation IDs are different from message IDs. Only explicit parent links must match.
    const parents = [row.reply_to_message_id, payload.reply_to_message_id,
      row.parent_message_id, payload.parent_message_id];
    if (parents.some(id => id != null && id !== "" && !accepted.has(string(id)))) continue;
    const id = string(payload.id) || string(row.message_id) || row.seq;
    if ((latest.get(id)?.seq ?? -1) <= row.seq) latest.set(id, row);
  }

  for (const row of latest.values()) {
    const payload = object(row.payload);
    const videos = object(payload.data).videos;
    if (payload.kind !== "video" || !Array.isArray(videos)) continue;
    for (const entry of videos) {
      const video = object(entry);
      if (video.missing === true || (video.mime != null && video.mime !== MUSE_VIDEO_MIME)) continue;
      const path = normalizeAllowedSandboxPath(string(video.path));
      if (path && generatedVideo(path)) return [path];
    }
  }
  return [];
}

// ftyp alone also matches HEIC, AVIF, QuickTime and other ISO BMFF containers.
// Verify the MP4 brand and complete top-level boxes, not codec playability.
function hasMp4Signature(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourCC = (i: number) => String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2], bytes[i + 3]);
  const brand = fourCC(8);
  if (fourCC(4) !== "ftyp" || !/^(?:isom|iso[2-9]|mp4[12]|avc1|M4V |dash|MSNV)$/.test(brand)) return false;
  const headerSize = view.getUint32(0);
  if (headerSize < 16 || headerSize % 4 !== 0 || headerSize > bytes.length) return false;
  let movie = false, media = false;
  let offset = headerSize;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) return false;
    const type = fourCC(offset + 4);
    let size = view.getUint32(offset);
    let header = 8;
    if (size === 0) size = bytes.length - offset;
    else if (size === 1) {
      // A 64-bit box in a bounded 6 MiB file cannot have any high bits set.
      if (bytes.length - offset < 16 || view.getUint32(offset + 8)) return false;
      size = view.getUint32(offset + 12);
      header = 16;
    }
    if (size < header || size > bytes.length - offset) return false;
    if (type === "moov" && size > header) movie = true;
    if (type === "mdat" && size > header) media = true;
    offset += size;
  }
  return movie && media;
}

/** Never fall back to text paths, remote URLs or a second transfer on failure. */
export async function readMuseVideo(rpc: VideoRpc,
                                    paths: readonly string[],
                                    signal: AbortSignal): Promise<Uint8Array | null> {
  signal.throwIfAborted();
  const path = paths[0];
  if (!rpc.raw || !path || !generatedVideo(path)) return null;
  try {
    // The shared sandbox reader validates stat and all 512 KiB ranges on this same Noise connection.
    const { bytes } = await readSandboxFile(async operation => {
      signal.throwIfAborted();
      const result = await operation(rpc as MuseRpc);
      signal.throwIfAborted();
      return result;
    }, path);
    return hasMp4Signature(bytes) ? bytes : null;
  } catch {
    // Leave the text reply intact without exposing paths or transport diagnostics.
    signal.throwIfAborted();
    return null;
  }
}
