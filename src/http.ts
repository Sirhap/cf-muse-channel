export function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

export function validAdminKey(key: string): boolean {
  return /^[!-~]{12,512}$/.test(key);
}

export interface RelayKeyBindings {
  DEMO_KEY?: string;
  MANAGED_PUBLIC_HOST?: string;
  MANAGED_DEMO_KEY?: string;
}

/** Keep each public hostname on its existing client credential after consolidating Workers. */
export function relayKeyForHost(env: RelayKeyBindings,
                                hostname: string): string {
  if (hostname === env.MANAGED_PUBLIC_HOST) return env.MANAGED_DEMO_KEY ?? "";
  return env.DEMO_KEY ?? "";
}

export async function authorized(request: Request, key: string, minimumLength = 32): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  return matchesKey(header.slice(7), key, minimumLength);
}

export async function matchesKey(candidate: string, key: string, minimumLength = 32): Promise<boolean> {
  if (key.length < minimumLength || key.length > 512 || !candidate || candidate.length > 512
      || /\s/.test(key) || /\s/.test(candidate)) return false;
  // Reuse the old channel's bounded, fixed-length hash comparison.
  const encoder = new TextEncoder();
  const [expected, actual] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(key)),
    crypto.subtle.digest("SHA-256", encoder.encode(candidate)),
  ]);
  return crypto.subtle.timingSafeEqual(expected, actual);
}
