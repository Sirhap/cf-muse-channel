import { base64ToBytes, imageMimeForExtension, sniffExtension } from "./managed/media";
import { object, string } from "./managed/protocol";

// Leave headroom for Base64 expansion, transcript escaping and Muse's 2 MiB stream envelope.
export const MAX_CHAT_IMAGE_BYTES = 1024 * 1024;
export const MAX_CHAT_IMAGES = 4;

export interface ChatInputImage {
  type: "image";
  mime_type: string;
  filename: string;
  data_base64: string;
}

export class ChatImageInputError extends Error {
  constructor(readonly status: 400 | 413, readonly code: string, message: string) { super(message); }
}

/** Identify the wire part only. parseChatInputImages validates the URL and bytes. */
export function isChatImagePart(part: unknown): boolean {
  return object(part).type === "image_url";
}

function invalidImage(): never {
  throw new ChatImageInputError(400, "invalid_image", "请直接附上 Base64 编码的 JPEG、PNG、WebP 或 GIF 图片，不支持外部链接。");
}

/** Convert one selected user turn's inline images only; never resolve URLs or stage sandbox files. */
export function parseChatInputImages(parts: readonly unknown[]): ChatInputImage[] {
  if (parts.length > MAX_CHAT_IMAGES) {
    throw new ChatImageInputError(400, "too_many_images", "每次最多发送 4 张图片。");
  }
  let remaining = MAX_CHAT_IMAGE_BYTES;
  return parts.map((part, index) => {
    if (!isChatImagePart(part)) invalidImage();
    const uri = string(object(object(part).image_url).url);
    const prefix = /^data:(image\/(?:jpeg|png|webp|gif));base64,/.exec(uri);
    if (!prefix) invalidImage();
    const data = uri.slice(prefix[0].length);
    if (!data.length || data.length % 4 !== 0) invalidImage();
    const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
    const size = data.length / 4 * 3 - padding;
    if (size > remaining) {
      throw new ChatImageInputError(413, "image_too_large", "图片总大小不能超过 1 MiB，请压缩后重试。");
    }
    // Check the alphabet and final pad bits without decoding/re-encoding the whole image.
    if (/[^A-Za-z0-9+/]/.test(data.slice(0, data.length - padding))) invalidImage();
    const tail = data.slice(-4);
    if (padding && btoa(atob(tail)) !== tail) invalidImage();
    const header = base64ToBytes(data.slice(0, 24));
    const ext = sniffExtension(header);
    if (imageMimeForExtension(ext) !== prefix[1]) invalidImage();
    // The general media sniffer checks only the first four of the eight PNG signature bytes.
    if (ext === "png" && (header[4] !== 13 || header[5] !== 10 || header[6] !== 26 || header[7] !== 10)) invalidImage();
    remaining -= size;
    return { type: "image", mime_type: prefix[1], filename: `openchat-${index + 1}.${ext}`, data_base64: data };
  });
}
