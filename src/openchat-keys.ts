import { matchesKey } from "./http";

export const OPENCHAT_KEY_PATH = "/admin/openchat/key";
export const OPENCHAT_KEY_REVEAL_PATH = OPENCHAT_KEY_PATH + "/reveal";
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

async function encryptionKey(configuredKey: string) {
  const material = await crypto.subtle.digest("SHA-256", encoder.encode("openchat-key-reveal:v1\0" + configuredKey));
  return crypto.subtle.importKey("raw", material, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function encrypt(key: string, hash: string, configuredKey: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(hash) },
    await encryptionKey(configuredKey), encoder.encode(key));
  return { iv: iv.buffer, ciphertext };
}

/** Auth still uses the hash. A separate encrypted record is readable only on the admin reveal path. */
export class OpenChatKeyStore {
  constructor(private readonly storage: DurableObjectStorage) {
    this.sql.exec("CREATE TABLE IF NOT EXISTS openchat_key (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL)");
    // Separate table: older Worker versions can still issue and revoke during a rolling deploy or rollback.
    this.sql.exec("CREATE TABLE IF NOT EXISTS openchat_key_reveal (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL, iv BLOB NOT NULL, ciphertext BLOB NOT NULL)");
  }

  private get sql() { return this.storage.sql; }

  status() {
    const entry = this.sql.exec<{ revealable: number }>(`SELECT (r.hash IS NOT NULL) AS revealable
      FROM openchat_key k LEFT JOIN openchat_key_reveal r ON r.id=k.id AND r.hash=k.hash WHERE k.id=1`).toArray()[0];
    return { issued: Boolean(entry), revealable: entry?.revealable === 1 };
  }

  async accepts(candidate: string) {
    if (!issuedKeyPattern.test(candidate)) return false;
    const hash = await digest(candidate);
    return this.sql.exec("SELECT 1 FROM openchat_key WHERE id=1 AND hash=?", hash).toArray().length > 0;
  }

  private saveCopy(hash: string, sealed: { iv: ArrayBuffer; ciphertext: ArrayBuffer }) {
    this.sql.exec("INSERT OR REPLACE INTO openchat_key_reveal VALUES (1, ?, ?, ?)", hash, sealed.iv, sealed.ciphertext);
  }

  async issue(configuredKey: string) {
    if (this.status().issued) return null;
    const prefix = "mchat_ui_" + base64url(crypto.getRandomValues(new Uint8Array(32)));
    const key = prefix + "." + await signature(prefix, configuredKey);
    const hash = await digest(key);
    const sealed = await encrypt(key, hash, configuredKey);
    return this.storage.transactionSync(() => {
      // A concurrent issue must never replace a credential already handed to another client.
      if (!this.sql.exec("INSERT OR IGNORE INTO openchat_key VALUES (1, ?)", hash).rowsWritten) return null;
      this.saveCopy(hash, sealed);
      return key;
    });
  }

  async reveal(configuredKey: string) {
    const row = this.sql.exec<{ hash: string; iv: ArrayBuffer; ciphertext: ArrayBuffer }>(`SELECT r.hash,r.iv,r.ciphertext
      FROM openchat_key_reveal r JOIN openchat_key k ON r.id=k.id AND r.hash=k.hash WHERE r.id=1`).toArray()[0];
    if (!row) return null;
    try {
      const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: row.iv, additionalData: encoder.encode(row.hash) },
        await encryptionKey(configuredKey), row.ciphertext);
      const key = new TextDecoder().decode(clear);
      // Recheck authority after the await in case the key was revoked or replaced.
      return await this.accepts(key) ? key : null;
    } catch { return null; }
  }

  /** Import the plaintext of the exact still-active legacy key, without rotating it. */
  async restore(candidate: string, configuredKey: string) {
    if (!await verifyIssuedOpenChatKey(candidate, configuredKey)) return false;
    const hash = await digest(candidate);
    if (!this.sql.exec("SELECT 1 FROM openchat_key WHERE id=1 AND hash=?", hash).toArray().length) return false;
    const sealed = await encrypt(candidate, hash, configuredKey);
    return this.storage.transactionSync(() => {
      if (!this.sql.exec("SELECT 1 FROM openchat_key WHERE id=1 AND hash=?", hash).toArray().length) return false;
      this.saveCopy(hash, sealed);
      return true;
    });
  }

  revoke() {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM openchat_key WHERE id=1");
      this.sql.exec("DELETE FROM openchat_key_reveal WHERE id=1");
    });
  }
}
