import { MuseRpc } from "./noise";
import { openGadgetSocket, refreshGadget, type GadgetCredentials, type GadgetSocket } from "./gadget";

const FIRST_REFRESH_MS = 5 * 60_000;
const REFRESH_INTERVAL_MS = 2 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const MIN_ON_DEMAND_ROTATION_MS = 60_000;
const MAX_REFRESHES_PER_TICK = 4;

/** Stores imported device credentials and coordinates rotation in the account registry DO. */
export class GadgetStore {
  private readonly active = new Set<string>();
  private readonly rotations = new Map<string, Promise<string | undefined>>();

  constructor(private readonly sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS gadget_credentials (
      account_id TEXT PRIMARY KEY REFERENCES muse_accounts(id) ON DELETE CASCADE,
      value TEXT NOT NULL, verified_at INTEGER NOT NULL,
      next_refresh_at INTEGER, last_refreshed_at INTEGER, refresh_error TEXT
    )`);
    const columns = new Set(sql.exec<{ name: string }>("PRAGMA table_info(gadget_credentials)").toArray().map((row) => row.name));
    if (!columns.has("next_refresh_at")) sql.exec("ALTER TABLE gadget_credentials ADD COLUMN next_refresh_at INTEGER");
    if (!columns.has("last_refreshed_at")) sql.exec("ALTER TABLE gadget_credentials ADD COLUMN last_refreshed_at INTEGER");
    if (!columns.has("refresh_error")) sql.exec("ALTER TABLE gadget_credentials ADD COLUMN refresh_error TEXT");
  }

  async exclusive<T>(id: string, operation: () => Promise<T>): Promise<T | undefined> {
    if (this.active.has(id)) return undefined;
    this.active.add(id);
    try { return await operation(); }
    finally { this.active.delete(id); }
  }

  private duplicateDevice(id: string, deviceId: string): boolean {
    return this.sql.exec("SELECT 1 FROM gadget_credentials WHERE account_id<>? AND json_extract(value, '$.deviceId')=? LIMIT 1", id, deviceId)
      .toArray().length > 0;
  }

  saveImport(id: string, accountCreatedAt: number, credentials: GadgetCredentials):
    "saved" | "account_not_found" | "duplicate_gadget_device" | "gadget_already_managed" {
    if (this.duplicateDevice(id, credentials.deviceId)) return "duplicate_gadget_device";
    const existing = this.sql.exec<{ value: string; last_refreshed_at: number | null; refresh_error: string | null }>(
      "SELECT value, last_refreshed_at, refresh_error FROM gadget_credentials WHERE account_id=?", id).toArray().at(0);
    if (existing) {
      const current = JSON.parse(existing.value) as GadgetCredentials;
      if (current.deviceId === credentials.deviceId) {
        if (current.refreshToken.split(":").at(-1) === credentials.refreshToken.split(":").at(-1)) return "saved";
        // A previously exported JSON must not replace a token the Worker has already rotated.
        if (existing.last_refreshed_at !== null && existing.refresh_error !== "refresh_token_rejected") return "gadget_already_managed";
      }
    }
    const now = Date.now();
    const row = this.sql.exec<{ verified_at: number }>(`INSERT INTO gadget_credentials (account_id, value, verified_at, next_refresh_at)
      SELECT id, ?, ?, ? FROM muse_accounts WHERE id=? AND created_at=?
      ON CONFLICT(account_id) DO UPDATE SET value=excluded.value, verified_at=excluded.verified_at,
        next_refresh_at=excluded.next_refresh_at, last_refreshed_at=NULL, refresh_error=NULL
      RETURNING verified_at`, JSON.stringify(credentials), now, now + FIRST_REFRESH_MS, id, accountCreatedAt).toArray().at(0);
    return row ? "saved" : "account_not_found";
  }

  status(id: string) {
    const row = this.sql.exec<{ verified_at: number; next_refresh_at: number | null; last_refreshed_at: number | null; refresh_error: string | null }>(
      "SELECT verified_at, next_refresh_at, last_refreshed_at, refresh_error FROM gadget_credentials WHERE account_id=?", id).toArray()[0];
    return {
      ok: true, configured: Boolean(row), last_verified_at: row?.verified_at ?? null,
      last_refreshed_at: row?.last_refreshed_at ?? null, refresh_error: row?.refresh_error ?? null,
      next_refresh_at: row ? row.next_refresh_at ?? (row.refresh_error === "refresh_token_rejected" ? null : row.verified_at) : null,
    };
  }

  /** Read only the selected Gadget. Never fall back to Cookie or rotate device credentials. */
  async probe(id: string) {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM gadget_credentials WHERE account_id=?", id).toArray()[0];
    if (!row) return { ok: false, stage: "credentials" };
    let stage = "discovery";
    let rpc: MuseRpc | undefined;
    try {
      const { accessToken } = JSON.parse(row.value) as GadgetCredentials;
      const result = await openGadgetSocket(accessToken, undefined, () => { stage = "websocket"; });
      if (result.kind !== "ready") return { ok: false, stage, error: result.kind, upstream_status: result.upstream_status };
      stage = "noise";
      rpc = await MuseRpc.connect(result.socket.webSocket!);
      stage = "subscription";
      const status = await rpc.probeSubscription();
      return { ok: status >= 200 && status < 300, stage, status };
    } catch {
      return { ok: false, stage };
    } finally {
      rpc?.close();
    }
  }

  /** Keep device and VM tokens inside the credential coordinator. Retry rotation only after explicit rejection. */
  async connect(id: string,
                vm?: string): Promise<GadgetSocket> {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM gadget_credentials WHERE account_id=?", id).toArray()[0];
    if (!row) return { kind: "unavailable" };
    const { accessToken } = JSON.parse(row.value) as GadgetCredentials;
    const result = await openGadgetSocket(accessToken, vm);
    if (result.kind !== "access_rejected") return result;
    const refreshed = await this.rotate(id, accessToken);
    if (refreshed) return openGadgetSocket(refreshed, vm);
    return { kind: this.status(id).refresh_error === "refresh_token_rejected" ? "unavailable" : "temporary" };
  }

  async renewDue(): Promise<void> {
    const rows = this.sql.exec<{ account_id: string }>(`SELECT account_id FROM gadget_credentials
      WHERE (refresh_error IS NULL OR refresh_error <> 'refresh_token_rejected')
        AND COALESCE(next_refresh_at, verified_at) <= ?
      ORDER BY COALESCE(next_refresh_at, verified_at), account_id LIMIT ?`, Date.now(), MAX_REFRESHES_PER_TICK).toArray();
    const results = await Promise.allSettled(rows.map(({ account_id }) => this.rotate(account_id)));
    if (results.some(({ status }) => status === "rejected")) throw new Error("gadget_refresh_storage_failed");
  }

  private rotate(id: string,
                 rejectedAccess?: string): Promise<string | undefined> {
    const pending = this.rotations.get(id);
    if (pending) return pending;
    const rotation = this.exclusive(id, () => this.renew(id, rejectedAccess)).finally(() => this.rotations.delete(id));
    this.rotations.set(id, rotation);
    return rotation;
  }

  private async renew(id: string,
                      rejectedAccess?: string): Promise<string | undefined> {
    const row = this.sql.exec<{ value: string; next_at: number; last_refreshed_at: number | null; refresh_error: string | null }>(`SELECT value,
      COALESCE(next_refresh_at, verified_at) AS next_at, last_refreshed_at, refresh_error FROM gadget_credentials WHERE account_id=?`, id).toArray()[0];
    if (!row) return undefined;
    const credentials = JSON.parse(row.value) as GadgetCredentials;
    if (rejectedAccess && credentials.accessToken !== rejectedAccess) return credentials.accessToken;
    if (row.refresh_error === "refresh_token_rejected" || (row.next_at > Date.now() && (!rejectedAccess || row.refresh_error))) return undefined;
    if (rejectedAccess && row.last_refreshed_at !== null && Date.now() - row.last_refreshed_at < MIN_ON_DEMAND_ROTATION_MS) return undefined;
    const result = this.duplicateDevice(id, credentials.deviceId)
      ? { ok: false as const, error: "duplicate_gadget_device" as const }
      : await refreshGadget(credentials);
    const now = Date.now();
    if (result.ok) {
      const updated = this.sql.exec(`UPDATE gadget_credentials SET value=?, last_refreshed_at=?, next_refresh_at=?, refresh_error=NULL
        WHERE account_id=? AND value=? RETURNING account_id`, JSON.stringify(result.credentials), now, now + REFRESH_INTERVAL_MS, id, row.value);
      return updated.toArray().length ? result.credentials.accessToken : undefined;
    }
    const { error } = result;
    this.sql.exec("UPDATE gadget_credentials SET refresh_error=?, next_refresh_at=? WHERE account_id=? AND value=?",
      error, error === "refresh_token_rejected" ? null : now + RETRY_MS, id, row.value);
    return undefined;
  }
}
