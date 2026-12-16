import { describe, expect, it, vi } from "vitest";
import { MAX_MEDIA_BYTES } from "../src/managed/media";
import { museVideoPaths, readMuseVideo } from "../src/openai-muse-videos";

const file = "workspace/imagine_media/gold-price.mp4";
const other = "workspace/imagine_media/second.mp4";
const accepted = new Set(["question", "answer"]);
const signal = new AbortController().signal;

function card(seq: number,
              path = file,
              extra: Record<string, unknown> = {}) {
  return { seq, event_name: "delta.presentation", message_id: "p" + seq, payload: {
    kind: "video", role: "assistant", session_id: "here",
    data: { videos: [{ path, mime: "video/mp4" }] }, ...extra,
  } };
}

function box(type: string,
             data: Uint8Array) {
  const output = new Uint8Array(data.length + 8);
  new DataView(output.buffer).setUint32(0, output.length);
  output.set(new TextEncoder().encode(type), 4);
  output.set(data, 8);
  return output;
}

function clip(payloadLength = 16,
              brand = "isom") {
  const ftyp = box("ftyp", new TextEncoder().encode(brand + "\0\0\0\0isommp42"));
  const moov = box("moov", box("mvhd", new Uint8Array(16)));
  const mdat = box("mdat", new Uint8Array(payloadLength));
  const bytes = new Uint8Array(ftyp.length + moov.length + mdat.length);
  bytes.set(ftyp);
  bytes.set(moov, ftyp.length);
  bytes.set(mdat, ftyp.length + moov.length);
  return bytes;
}

function fixture(bytes = clip()) {
  return {
    call: vi.fn(async () => ({ kind: "file", size: bytes.length })),
    raw: vi.fn(async () => ({ status: 200, body: bytes, headers: new Headers() })),
  };
}

describe("Muse generated video", () => {
  it("uses the newest revision, accepts a standalone presentation and keeps at most one MP4", () => {
    const rows = [card(4, "sandbox://" + file, { id: "card", parent_message_id: "question" }),
      card(3, other, { id: "card" }), card(5, other, { reply_to_message_id: "answer" })];
    expect(museVideoPaths(rows, "here", 2, accepted)).toEqual([file]);
    expect(museVideoPaths([card(3), { ...card(4), message_id: "p3", payload: {
      kind: "video", data: { videos: [{ path: file, missing: true }] },
    } }], "here", 2, accepted)).toEqual([]);
  });

  it("rejects unrelated, prior, user, missing, wrong-type and body-only artifacts", () => {
    const rows = [card(1), card(2), card(3, file, { session_id: "elsewhere" }), { ...card(4), session_id: "other" },
      card(5, file, { parent_message_id: "foreign" }), { ...card(6), reply_to_message_id: "foreign" },
      card(7, file, { role: "user" }), card(8, file, { kind: "image" }), { ...card(9), role: "tool" },
      { ...card(10), event_name: "message.assistant", display_text: "[[FILE:" + file + "]]" },
      card(11, file, { data: { videos: [{ path: file, mime: "application/pdf" }] } })];
    expect(museVideoPaths(rows, "here", 2, accepted)).toEqual([]);
  });

  it("never reads URLs, nested, disguised or unrelated files", async () => {
    const denied = ["https://example.invalid/" + file, "workspace/movie.mp4",
      ...["../private.mp4", ".hidden.mp4", "token.json.mp4", "a%2fb.mp4", "a\\b.mp4",
        "v.mp4#clip.mp4", "a.webm", "nested/movie.mp4"].map(name => "workspace/imagine_media/" + name)];
    expect(museVideoPaths(denied.map((path, i) => card(i + 3, path)), "here", 2, accepted)).toEqual([]);
    const rpc = fixture();
    for (const path of denied) expect(await readMuseVideo(rpc, [path], signal)).toBeNull();
    expect(rpc.call).not.toHaveBeenCalled();
    expect(rpc.raw).not.toHaveBeenCalled();
  });

  it("reassembles only the selected MP4 via verified ranges and checks the 6 MiB cap before allocation", async () => {
    const bytes = clip(524288, "mp42");
    const rpc = fixture(bytes);
    const part = (start: number, end: number) => ({
      status: 206, body: bytes.subarray(start, end + 1),
      headers: new Headers({ "content-range": "bytes " + start + "-" + end + "/" + bytes.length }),
    });
    rpc.raw.mockResolvedValueOnce(part(0, 524287)).mockResolvedValueOnce(part(524288, bytes.length - 1));
    const video = await readMuseVideo(rpc, [file, other], signal);
    expect(video?.length).toBe(bytes.length);
    expect(video?.every((value, i) => value === bytes[i])).toBe(true);
    expect(rpc.call).toHaveBeenCalledExactlyOnceWith("/fs/stat", 0, "POST", { path: file }, expect.any(Number));
    expect(rpc.raw).toHaveBeenCalledTimes(2);
    expect(rpc.raw).toHaveBeenLastCalledWith("/media/raw/" + file, 0, "GET",
      { range: "bytes=524288-" + (bytes.length - 1) }, expect.any(Number), expect.any(Number));
    const large = fixture();
    large.call.mockResolvedValueOnce({ kind: "file", size: MAX_MEDIA_BYTES + 1 });
    expect(await readMuseVideo(large, [file, other], signal)).toBeNull();
    expect(large.raw).not.toHaveBeenCalled();
  });

  it("rejects non-video ftyp brands, corrupt boxes, partial ranges and transport errors", async () => {
    const damaged = clip();
    new DataView(damaged.buffer).setUint32(24, 1);
    for (const bytes of [clip(4, "avif"), clip(4, "heic"), clip(4, "qt  "), clip(0),
      clip().subarray(0, 24), clip().subarray(0, -1), damaged, new TextEncoder().encode("not a video")]) {
      expect(await readMuseVideo(fixture(bytes), [file], signal)).toBeNull();
    }
    const rpc = fixture();
    rpc.raw.mockRejectedValueOnce(new Error("private upstream details"))
      .mockResolvedValueOnce({ status: 206, body: clip(), headers: new Headers() });
    expect(await readMuseVideo(rpc, [file, other], signal)).toBeNull();
    expect(await readMuseVideo(rpc, [file, other], signal)).toBeNull();
  });

  it("propagates cancellation before fetching bytes", async () => {
    const rpc = fixture();
    const controller = new AbortController();
    rpc.call.mockImplementationOnce(async () => {
      controller.abort();
      return { kind: "file", size: 100 };
    });
    await expect(readMuseVideo(rpc, [file], controller.signal)).rejects.toThrow();
    expect(rpc.raw).not.toHaveBeenCalled();
  });
});
