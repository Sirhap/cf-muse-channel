import { refreshGadget, type GadgetCredentials } from "./gadget";

const FIRST_REFRESH_MS = 5 * 60_000;
const REFRESH_INTERVAL_MS = 2 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const MAX_REFRESHES_PER_TICK = 4;

/** Stores imported device credentials and coordinates rotation in the account registry DO. */
export class GadgetStore {
  private readonly active = new Set<string>();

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

  async renewDue(): Promise<void> {
    const rows = this.sql.exec<{ account_id: string }>(`SELECT account_id FROM gadget_credentials
      WHERE (refresh_error IS NULL OR refresh_error <> 'refresh_token_rejected')
        AND COALESCE(next_refresh_at, verified_at) <= ?
      ORDER BY COALESCE(next_refresh_at, verified_at), account_id LIMIT ?`, Date.now(), MAX_REFRESHES_PER_TICK).toArray();
    const results = await Promise.allSettled(rows.map(({ account_id }) => this.exclusive(account_id, () => this.renew(account_id))));
    if (results.some(({ status }) => status === "rejected")) throw new Error("gadget_refresh_storage_failed");
  }

  private async renew(id: string): Promise<void> {
    const row = this.sql.exec<{ value: string }>(`SELECT value FROM gadget_credentials WHERE account_id=?
      AND (refresh_error IS NULL OR refresh_error <> 'refresh_token_rejected')
      AND COALESCE(next_refresh_at, verified_at) <= ?`, id, Date.now()).toArray()[0];
    if (!row) return;
    const credentials = JSON.parse(row.value) as GadgetCredentials;
    const result = this.duplicateDevice(id, credentials.deviceId)
      ? { ok: false as const, error: "duplicate_gadget_device" as const }
      : await refreshGadget(credentials);
    const now = Date.now();
    if (result.ok) {
      this.sql.exec(`UPDATE gadget_credentials SET value=?, last_refreshed_at=?, next_refresh_at=?, refresh_error=NULL
        WHERE account_id=? AND value=?`, JSON.stringify(result.credentials), now, now + REFRESH_INTERVAL_MS, id, row.value);
      return;
    }
    const { error } = result;
    this.sql.exec("UPDATE gadget_credentials SET refresh_error=?, next_refresh_at=? WHERE account_id=? AND value=?",
      error, error === "refresh_token_rejected" ? null : now + RETRY_MS, id, row.value);
  }
}
