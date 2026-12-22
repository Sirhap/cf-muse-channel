import { afterEach, expect, it, vi } from "vitest";
import { refreshGadget, verifyGadget } from "../src/gadget";

const device = { accessToken: "fixture", refreshToken: "fixture", sdkToken: "fixture", deviceId: "fixture" };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("releases Gadget deadlines on success, denial and network failure", async () => {
  vi.useFakeTimers();
  // Model the runtime-owned timer too. It cannot be cleared by fetch completion.
  vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const responses = [Response.json({ vm_list: [{ vm_id: "fixture" }] }), new Response(null, { status: 401 })];
  vi.stubGlobal("fetch", async () => {
    const response = responses.shift();
    if (!response) throw new Error("offline");
    return response;
  });
  const before = vi.getTimerCount();
  expect(await verifyGadget(device)).toEqual({ ok: true });
  expect(await refreshGadget(device)).toEqual({ ok: false, error: "refresh_token_rejected" });
  expect(await verifyGadget(device)).toEqual({ ok: false, error: "gadget_api_unavailable" });
  expect(vi.getTimerCount()).toBe(before);
});

it("keeps the deadline through a stalled response body", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => new Response(new ReadableStream({
    start(stream) { init.signal!.addEventListener("abort", () => stream.error(new Error("timeout"))); },
  })));
  const pending = verifyGadget(device);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await pending).toEqual({ ok: false, error: "gadget_api_unavailable" });
});
