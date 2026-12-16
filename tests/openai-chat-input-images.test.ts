import { describe, expect, it } from "vitest";
import { bytesToBase64 } from "../src/managed/crypto";
import { ChatImageInputError, isChatImagePart, MAX_CHAT_IMAGE_BYTES, parseChatInputImages } from "../src/openai-chat-input-images";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const webp = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const gif = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
const part = (url: string) => ({ type: "image_url", image_url: { url } });
const image = (kind: string, data: string) => part("data:image/" + kind + ";base64," + data);

function sizedJpeg(size: number) {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0]);
  bytes.set([0xff, 0xd9], size - 2);
  return image("jpeg", bytesToBase64(bytes));
}

describe("OpenChat inline images", () => {
  it("preserves canonical inline payloads in order and ignores caller filenames", () => {
    const jpeg = sizedJpeg(128);
    expect(parseChatInputImages([])).toEqual([]);
    expect(isChatImagePart(jpeg)).toBe(true);
    expect(isChatImagePart({ type: "file" })).toBe(false);
    const images = parseChatInputImages([{ ...jpeg, filename: "../../untrusted.jpg" }, image("png", png),
      image("webp", webp), image("gif", gif)]);
    expect(images).toEqual(["jpg", "png", "webp", "gif"].map((ext, i) => ({
      type: "image", mime_type: i ? "image/" + ext : "image/jpeg", filename: "openchat-" + (i + 1) + "." + ext,
      data_base64: [jpeg.image_url.url.split(",")[1], png, webp, gif][i],
    })));
  });

  it("rejects non-inline sources, malformed parts, MIME mismatches and noncanonical data", () => {
    const invalid = [null, {}, { type: "image_url", image_url: "data:image/png;base64," + png },
      part("https://example.invalid/private.png"), part("file:///private.png"), part("sandbox://workspace/private.png"),
      part("data:image/png;charset=utf-8;base64," + png), image("svg+xml", btoa("<svg/>")),
      image("jpeg", png), image("png", btoa("\x89PNGfake")), image("png", gif), image("webp", ""),
      image("png", png.slice(0, -1)), image("gif", gif.replace("Ow==", "Ox==")), image("gif", gif + "===="),
      image("gif", gif.slice(0, 8) + "    " + gif.slice(8)), image("png", png.slice(0, 12) + "!!!!" + png.slice(12))];
    for (const value of invalid) {
      expect(() => parseChatInputImages([value])).toThrowError(ChatImageInputError);
      expect(() => parseChatInputImages([value])).toThrowError(expect.objectContaining({ status: 400, code: "invalid_image" }));
    }
  });

  it("enforces the count, decoded bytes at the padding boundary, and aggregate budget", () => {
    expect(() => parseChatInputImages(Array(5).fill(image("png", png))))
      .toThrowError(expect.objectContaining({ status: 400, code: "too_many_images" }));
    expect(parseChatInputImages([sizedJpeg(MAX_CHAT_IMAGE_BYTES)])).toHaveLength(1);
    expect(() => parseChatInputImages([sizedJpeg(MAX_CHAT_IMAGE_BYTES + 1)]))
      .toThrowError(expect.objectContaining({ status: 413, code: "image_too_large" }));
    const half = sizedJpeg(MAX_CHAT_IMAGE_BYTES / 2);
    expect(parseChatInputImages([half, half])).toHaveLength(2);
    expect(() => parseChatInputImages([half, half, image("gif", gif)]))
      .toThrowError(expect.objectContaining({ status: 413, code: "image_too_large" }));
  });
});
