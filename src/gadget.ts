import { AdminInputError, mediaType, readBoundedBody } from "./admin-input";
import { MUSE_GADGET_HEADER, MUSE_VM_HEADER } from "./managed/muse-owner";
import { openNoiseWebSocket, ProbeError } from "./muse";

const GADGET_API = "https://api.muse.ai";
const GADGET_NOISE_HOST = "hatch.metaaivm.com";
const SDK_TOKEN = /^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const BEARER_TOKEN = /^[A-Za-z0-9._~+/:=-]{1,8192}$/;
const MAC = /^[\da-f]{2}(:[\da-f]{2}){5}$/i;
export const MAX_GADGET_BODY_BYTES = 32_768;
const GADGET_HEADERS = { "X-API-Version": "1.0.0", "User-Agent": "muse-client/0.1.0" };

export type GadgetCredentials = {
  accessToken: string;
  refreshToken: string;
  sdkToken: string;
  deviceId: string;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function token(value: unknown, pattern: RegExp): string | undefined {
  const candidate = typeof value === "string" ? value.trim() : "";
  return pattern.test(candidate) ? candidate : undefined;
}

/** Read the files produced by the local Gadget pairing tool. Network hosts are pinned. */
export async function readGadgetInput(request: Request): Promise<GadgetCredentials> {
  if (mediaType(request) !== "application/json") throw new AdminInputError("json_required", 415);
  let payload: Record<string, unknown> | undefined;
  try {
    payload = object(JSON.parse(await readBoundedBody(request, MAX_GADGET_BODY_BYTES, "gadget_payload_too_large")));
  } catch (error) {
    if (error instanceof AdminInputError) throw error;
    throw new AdminInputError("invalid_gadget_credentials", 400);
  }
  const pairing = object(payload?.pairing);
  const identity = object(payload?.identity);
  const accessToken = token(pairing?.access_token, BEARER_TOKEN);
  const refreshToken = token(pairing?.refresh_token, BEARER_TOKEN);
  const sdkToken = token(payload?.sdk_token, SDK_TOKEN);
  const mac = token(identity?.mac, MAC);
  if (!pairing || !accessToken || !refreshToken || !sdkToken || !mac || pairing.token_type !== "device") {
    throw new AdminInputError("invalid_gadget_credentials", 400);
  }
  if (pairing.sdk_token_hint && pairing.sdk_token_hint !== sdkToken.slice(0, 12)) {
    throw new AdminInputError("gadget_sdk_token_mismatch", 400);
  }
  if (!(pairing.api_url_v2 === undefined || pairing.api_url_v2 === "" || pairing.api_url_v2 === GADGET_API || pairing.api_url_v2 === GADGET_API + "/")
      || !(pairing.noise_host === undefined || pairing.noise_host === "" || pairing.noise_host === GADGET_NOISE_HOST)) {
    throw new AdminInputError("unsupported_gadget_host", 400);
  }
  return { accessToken, refreshToken, sdkToken, deviceId: "homelink-" + mac.replaceAll(":", "").slice(-6).toLowerCase() };
}

type GadgetVerification = { ok: true } | {
  ok: false;
  error: "gadget_token_rejected" | "gadget_api_unavailable" | "gadget_vm_unavailable";
  upstream_status?: number;
};

async function discoverGadgetVms(accessToken: string): Promise<{ ok: true; vms: unknown[] } | Exclude<GadgetVerification, { ok: true }>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(GADGET_API + "/fetch_vms", {
      headers: { ...GADGET_HEADERS, Authorization: `Bearer ${accessToken}` },
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, error: response.status === 401 ? "gadget_token_rejected" : "gadget_api_unavailable",
        upstream_status: response.status };
    }
    const data = object(JSON.parse(await readBoundedBody(response, 128 * 1024, "gadget_response_too_large")));
    const vms = data?.vm_list;
    if (!Array.isArray(vms)) return { ok: false, error: "gadget_api_unavailable" };
    return { ok: true, vms };
  } catch {
    return { ok: false, error: "gadget_api_unavailable" };
  } finally { clearTimeout(timeout); }
}

/** Verify the supplied access token through read-only VM discovery, with no token rotation. */
export async function verifyGadget(credentials: GadgetCredentials): Promise<GadgetVerification> {
  const result = await discoverGadgetVms(credentials.accessToken);
  if (!result.ok) return result;
  return result.vms.some((value) => {
    const id = object(value)?.vm_id;
    return typeof id === "string" && id.trim().length > 0;
  })
    ? { ok: true } : { ok: false, error: "gadget_vm_unavailable" };
}

export type GadgetSocket = { kind: "ready"; socket: Response }
  | { kind: "temporary" | "unavailable" | "access_rejected"; upstream_status?: number };

/** Use the VM token for the gateway upgrade. A pinned session requires that exact VM. */
export async function openGadgetSocket(accessToken: string,
                                       expectedVm?: string, onVmSelected?: () => void): Promise<GadgetSocket> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await discoverGadgetVms(accessToken);
    if (!result.ok) return { kind: result.error === "gadget_token_rejected" ? "access_rejected" : "temporary" };
    const vms = result.vms.flatMap((value) => {
      const entry = object(value);
      const id = token(entry?.vm_id, BEARER_TOKEN);
      const vmToken = token(entry?.vm_auth_token, BEARER_TOKEN);
      return id && vmToken ? [{ id, vmToken, isDefault: entry?.default === true }] : [];
    });
    const vm = expectedVm ? vms.find((entry) => entry.id === expectedVm) : vms.find((entry) => entry.isDefault) ?? vms[0];
    if (!vm) {
      const listed = expectedVm ? result.vms.some((value) => object(value)?.vm_id === expectedVm) : result.vms.length > 0;
      return { kind: listed ? "temporary" : "unavailable" };
    }
    onVmSelected?.();
    const url = new URL(`https://${GADGET_NOISE_HOST}/v1/noise`);
    url.searchParams.set("vm_id", vm.id);
    try {
      const upstream = await openNoiseWebSocket(url, {
        Authorization: `Bearer ${vm.vmToken}`, "User-Agent": GADGET_HEADERS["User-Agent"],
      });
      return { kind: "ready", socket: new Response(null, { status: 101, webSocket: upstream.webSocket,
        headers: { [MUSE_VM_HEADER]: vm.id, [MUSE_GADGET_HEADER]: "1" } }) };
    } catch (error) {
      // Refresh the edge's VM token once. This is independent of rotating the device credential.
      if (!(error instanceof ProbeError) || !error.upstreamStatus) return { kind: "temporary" };
      if (attempt || ![401, 403].includes(error.upstreamStatus)) {
        return { kind: "temporary", upstream_status: error.upstreamStatus };
      }
    }
  }
  return { kind: "temporary" };
}

export type GadgetRefreshError = "refresh_token_rejected" | "gadget_api_unavailable" | "invalid_refresh_response" | "duplicate_gadget_device";

/** Rotate both tokens in one request. The caller must persist the pair before making any further Muse requests. */
export async function refreshGadget(credentials: GadgetCredentials): Promise<
  { ok: true; credentials: GadgetCredentials } | { ok: false; error: GadgetRefreshError }
> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const current = credentials.refreshToken.split(":").at(-1);
    if (!current) return { ok: false, error: "refresh_token_rejected" };
    const response = await fetch(GADGET_API + "/device_token/refresh", {
      method: "POST",
      headers: { ...GADGET_HEADERS, Authorization: `Bearer hatch_refresh:${current}`, "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: credentials.deviceId, sdk_token: credentials.sdkToken }),
      redirect: "manual",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { ok: false, error: response.status === 401 ? "refresh_token_rejected" : "gadget_api_unavailable" };
    }
    let data;
    try {
      data = object(JSON.parse(await readBoundedBody(response, 32_768, "gadget_response_too_large")));
    } catch { return { ok: false, error: "invalid_refresh_response" }; }
    const payload = object(data?.payload ?? data);
    const accessToken = token(payload?.access_token, BEARER_TOKEN);
    const refreshToken = token(payload?.refresh_token, BEARER_TOKEN);
    if (accessToken && refreshToken) return { ok: true, credentials: { ...credentials, accessToken, refreshToken } };
    return { ok: false, error: "invalid_refresh_response" };
  } catch {
    return { ok: false, error: "gadget_api_unavailable" };
  } finally { clearTimeout(timeout); }
}
