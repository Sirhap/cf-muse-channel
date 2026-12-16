import { describe, expect, it, vi } from "vitest";
import { MAX_MEDIA_BYTES } from "../src/managed/media";
import { museImagePaths, readMuseImages } from "../src/openai-muse-images";

const file = "workspace/imagine_media/generated.webp";
const png = "workspace/imagine_media/second.png";
const webpBase64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const decode = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0));
const signal = new AbortController().signal;
const accepted = new Set(["input", "answer"]);
function card(seq: number, path = file, extra: Record<string, unknown> = {}) {
  return { seq, event_name: "delta.presentation", message_id: "card-" + seq, payload: {
    kind: "image", role: "assistant", session_id: "here", data: { images: [{ path }] }, ...extra,
  } };
}
function fixture(bytes = decode(webpBase64)) {
  return {
    call: vi.fn(async () => ({ kind: "file", size: bytes.length })),
    raw: vi.fn(async () => ({ status: 200, body: bytes })),
  };
}

describe("Muse presentation images", () => {
  it("takes the newest revision and handles an image-only reply with no assistant text", () => {
    const rows = [card(3, png, { id: "card" }), card(4, "sandbox://" + file, { id: "card" }),
      card(5, file, { parent_message_id: "input" }), card(6, png, { reply_to_message_id: "answer" })];
    expect(museImagePaths(rows, "here", 2, accepted)).toEqual([file, png]);
    expect(museImagePaths([card(3, file, { data: { images: [{ path: file, missing: true }] } })],
      "here", 2, accepted)).toEqual([]);
  });

  it("ignores old, unrelated, user, video and prose paths", () => {
    const rows = [card(1), card(2), card(3, file, { session_id: "other" }),
      { ...card(4), session_id: "other" }, card(5, file, { parent_message_id: "foreign" }),
      { ...card(6), reply_to_message_id: "foreign" }, card(7, file, { role: "user" }),
      card(8, file, { kind: "video" }),
      { ...card(9), event_name: "message.assistant", display_text: "[[FILE:" + file + "]]" }];
    expect(museImagePaths(rows, "here", 2, accepted)).toEqual([]);
  });

  it("rejects remote, private, disguised and escaped paths before invoking any RPC", async () => {
    const denied = ["https://example.invalid/" + file, "workspace/account.png", "workspace/imagine_media/../private.png",
      "workspace/imagine_media/.hidden.png", "workspace/imagine_media/a%2fb.png",
      "workspace/imagine_media/a\\b.png", "workspace/imagine_media/x.webp#bad.png", "workspace/imagine_media/key.svg",
      "workspace/imagine_media/credentials.env.png", "workspace/imagine_media/nested/foo.webp"];
    expect(museImagePaths(denied.map((path, i) => card(i + 3, path)), "here", 2, accepted)).toEqual([]);
    const rpc = fixture();
    for (const path of denied) expect(await readMuseImages(rpc, [path], signal)).toEqual([]);
    expect(rpc.call).not.toHaveBeenCalled();
    expect(rpc.raw).not.toHaveBeenCalled();
  });

  it("transfers verified WebP and PNG bytes as data URIs over the existing Noise connection", async () => {
    for (const [path, ext, encoded] of [[file, "webp", webpBase64], [png, "png", pngBase64]]) {
      const bytes = decode(encoded);
      const rpc = fixture(bytes);
      expect(await readMuseImages(rpc, [path, path], signal)).toEqual(["data:image/" + ext + ";base64," + encoded]);
      expect(rpc.call).toHaveBeenCalledExactlyOnceWith("/fs/stat", 0, "POST", { path }, expect.any(Number));
      expect(rpc.raw).toHaveBeenCalledExactlyOnceWith("/media/raw/" + path, 0, "GET",
        { range: "bytes=0-" + (bytes.length - 1) }, expect.any(Number), expect.any(Number));
    }
  });

  it("caps cards and reserves the remaining byte allowance before any raw download", async () => {
    const rows = Array.from({ length: 9 }, (_, i) => card(i + 3, "workspace/imagine_media/" + i + ".webp"));
    expect(museImagePaths(rows, "here", 2, accepted)).toHaveLength(4);
    const rpc = fixture();
    rpc.call.mockResolvedValueOnce({ kind: "file", size: decode(webpBase64).length })
      .mockResolvedValueOnce({ kind: "file", size: MAX_MEDIA_BYTES });
    expect(await readMuseImages(rpc, [file, png], signal)).toHaveLength(1);
    expect(rpc.raw).toHaveBeenCalledOnce();
  });

  it("never forwards invalid MIME, unverified ranges, or upstream diagnostics", async () => {
    const rpc = fixture();
    rpc.raw.mockRejectedValueOnce(new Error("private upstream details"))
      .mockResolvedValueOnce({ status: 206, body: decode(webpBase64) });
    expect(await readMuseImages(rpc, [file, "workspace/imagine_media/2.webp", png], signal)).toEqual([]);
    expect(await readMuseImages(fixture(new TextEncoder().encode("not an image")), [file], signal)).toEqual([]);
  });

  it("stops before fetching any bytes when aborted during stat", async () => {
    const rpc = fixture();
    const controller = new AbortController();
    rpc.call.mockImplementationOnce(async () => {
      controller.abort();
      return { kind: "file", size: 42 };
    });
    await expect(readMuseImages(rpc, [file], controller.signal)).rejects.toThrow();
    expect(rpc.raw).not.toHaveBeenCalled();
  });
});
