import { matchesKey } from "./http";

export const OPENCHAT_KEY_PATH = "/admin/openchat/key";
const issuedKeyPattern = /^(mchat_ui_[A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const encoder = new TextEncoder();

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signature(prefix: string, configuredKey: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(configuredKey),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(prefix))));
}

/** Reject fabricated keys at the edge, before looking up revocation in the credentials object. */
export async function verifyIssuedOpenChatKey(candidate: string, configuredKey: string) {
  const match = issuedKeyPattern.exec(candidate);
  return !!match && await matchesKey(match[2], await signature(match[1], configuredKey));
}

async function digest(key: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(key))));
}

/** One optional console-issued key, independent of the existing deployment secret. */
export class OpenChatKeyStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS openchat_key (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL)");
  }

  hasKey() {
    return this.sql.exec("SELECT 1 FROM openchat_key WHERE id=1").toArray().length > 0;
  }

  async accepts(candidate: string) {
    if (!issuedKeyPattern.test(candidate)) return false;
    const hash = await digest(candidate);
    return this.sql.exec("SELECT 1 FROM openchat_key WHERE id=1 AND hash=?", hash).toArray().length > 0;
  }

  async issue(configuredKey: string) {
    if (this.hasKey()) return null;
    const prefix = "mchat_ui_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
    const key = prefix + "." + await signature(prefix, configuredKey);
    const hash = await digest(key);
    // A concurrent issue must never replace a credential already handed to another client.
    const write = this.sql.exec("INSERT OR IGNORE INTO openchat_key VALUES (1, ?)", hash);
    return write.rowsWritten ? key : null;
  }

  revoke() {
    this.sql.exec("DELETE FROM openchat_key WHERE id=1");
  }
}
