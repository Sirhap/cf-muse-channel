import { object, string } from "./protocol";
import type { ManagedStore, Task } from "./store";

export const RECENT_TURN_MS = 20 * 60_000;
export const RUNNER_FRESH_MS = 90_000;
const ACTIVE_STATES = new Set(["running", "working", "processing", "in_progress", "queued", "pending", "streaming"]);
const TERMINAL_STATES = new Set(["completed", "succeeded", "failed", "error", "cancelled", "canceled"]);

type State = "attempting" | "submitted" | "received" | "unverified" | "settled";
type Runner = "working" | "terminal" | "unavailable" | "missing";
type Candidate = Task & { device_id: string };

export function explicitReplyParent(reply: string, event: Record<string, unknown>): string | undefined {
  const payload = object(event.payload);
  if (payload.reply_to_message_id === reply || event.reply_to_message_id === reply) return undefined;
  const parents = Array.from(new Set([payload.reply_to_message_id, payload.parent_message_id,
    event.reply_to_message_id, event.parent_message_id].map(string).filter((id) => id && id !== reply)));
  return parents.length === 1 ? parents[0] : undefined;
}

/** Three independent facts: input receipt, Muse execution and output delivery. */
export class NativeTurns {
  constructor(private store: ManagedStore, commit: <T>(fn: () => T) => T) {
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS native_turns (
      task_id INTEGER PRIMARY KEY, session TEXT NOT NULL, device_id TEXT NOT NULL,
      phase TEXT NOT NULL, input_at INTEGER NOT NULL, receipt_seq INTEGER, muse_message TEXT, terminal_at INTEGER)`);
    this.store.sql.exec("CREATE INDEX IF NOT EXISTS native_turns_session_phase ON native_turns(session,phase,input_at)");
    this.store.sql.exec("CREATE INDEX IF NOT EXISTS native_turns_muse_message ON native_turns(session,muse_message)");
    this.store.sql.exec("CREATE INDEX IF NOT EXISTS native_turns_recent ON native_turns(input_at)");
    this.store.sql.exec(`CREATE INDEX IF NOT EXISTS native_open_turns ON native_turns(input_at,session)
      WHERE phase IN ('attempting','submitted','received')`);
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS native_reply_parents (
      session TEXT NOT NULL, muse_reply TEXT NOT NULL, parent TEXT NOT NULL, output_task_id INTEGER NOT NULL,
      PRIMARY KEY(session,muse_reply))`);
    this.store.sql.exec("CREATE INDEX IF NOT EXISTS native_reply_parent_children ON native_reply_parents(session,parent)");
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS native_reply_evidence (
      session TEXT NOT NULL, muse_reply TEXT NOT NULL, turn_task_id INTEGER NOT NULL,
      output_task_id INTEGER NOT NULL, PRIMARY KEY (session,muse_reply))`);
    this.store.sql.exec("CREATE TABLE IF NOT EXISTS native_turn_epoch (session TEXT PRIMARY KEY, epoch INTEGER NOT NULL)");
    this.store.sql.exec(`CREATE TABLE IF NOT EXISTS native_runner_snapshot (
      session TEXT PRIMARY KEY, observed_at INTEGER NOT NULL, runner TEXT NOT NULL)`);
    if (!this.store.get("native-turn-ledger-v1")) commit(() => {
      // Import evidence already on disk, not guesses from the old awaiting bit.
      this.store.sql.exec(`INSERT OR IGNORE INTO native_turns(task_id,session,device_id,phase,input_at,receipt_seq)
        SELECT t.id,t.session,json_extract(d.value,'$'),
          CASE WHEN t.state='unknown' OR COALESCE(s.awaiting,0)=0 THEN 'unverified'
               WHEN json_extract(r.value,'$.confirmed_at') IS NOT NULL THEN 'received'
               ELSE 'submitted' END,
          COALESCE(json_extract(r.value,'$.sending_at'),t.created_at),json_extract(r.value,'$.event_seq')
        FROM tasks t JOIN metadata d ON d.key='device:' || t.id LEFT JOIN native_sessions s ON s.session=t.session
        LEFT JOIN metadata r ON r.key='native-input:' || t.id
        WHERE t.session IS NOT NULL AND t.state IN ('submitting','running','submitted','unknown')`);
      // Old open sessions have no trustworthy runtime assertion. Preserve history recovery.
      this.store.sql.exec(`UPDATE native_sessions SET history_retry_at=1 WHERE awaiting=1 AND history_retry_at=0`);
      this.store.set("native-turn-ledger-v1", true);
    });
  }

  claim(task: Task, session: string, device: string, now = Date.now()) {
    this.store.sql.exec("INSERT INTO native_turns(task_id,session,device_id,phase,input_at) VALUES (?,?,?,'attempting',?)",
      task.id, session, device, now);
    // A new input invalidates any earlier session-level snapshot.
    this.store.sql.exec("INSERT INTO native_turn_epoch VALUES (?,1) ON CONFLICT(session) DO UPDATE SET epoch=epoch+1", session);
    this.store.sql.exec("DELETE FROM native_runner_snapshot WHERE session=?", session);
  }

  sent(id: number) {
    this.store.sql.exec("UPDATE native_turns SET phase='submitted' WHERE task_id=? AND phase='attempting'", id);
  }

  uncertain(id: number) {
    this.store.sql.exec("UPDATE native_turns SET phase='unverified' WHERE task_id=? AND phase IN ('attempting','submitted')", id);
  }

  recoverInterrupted() {
    this.store.sql.exec(`UPDATE native_turns SET phase='unverified' WHERE phase='attempting'
      AND task_id IN (SELECT id FROM tasks WHERE state='unknown')`);
  }

  receive(task: Task, device: string, seq: number, museId: string) {
    const session = task.session;
    if (!session) return;
    this.store.sql.exec(`INSERT OR IGNORE INTO native_turns(task_id,session,device_id,phase,input_at) VALUES (?,?,?,'submitted',?)`,
      task.id, session, device, task.created_at);
    this.store.sql.exec(`UPDATE native_turns SET phase=CASE WHEN phase='settled' THEN phase ELSE 'received' END,
      receipt_seq=COALESCE(receipt_seq,?),muse_message=COALESCE(muse_message,NULLIF(?,'')) WHERE task_id=? AND device_id=?`, seq, museId, task.id, device);
    if (museId) this.linkDescendants(session, museId);
  }

  // Never LIMIT the unacknowledged turns: a burst can exceed any fixed top-N.
  candidateInputs(session: string, includeSubmitted: boolean): Candidate[] {
    // A parameterized OR forces a scan of every submitted turn even on an empty page.
    const states = includeSubmitted ? "t.state IN ('unknown','submitting','submitted')" : "t.state='unknown'";
    return this.store.sql.exec<Candidate>(`SELECT t.*,COALESCE(n.device_id,json_extract(d.value,'$')) device_id
      FROM tasks t LEFT JOIN native_turns n ON n.task_id=t.id
      LEFT JOIN metadata d ON d.key='device:' || t.id AND n.task_id IS NULL
      WHERE t.session=? AND n.receipt_seq IS NULL AND (n.task_id IS NOT NULL OR d.key IS NOT NULL)
        AND ${states}`, session).toArray();
  }

  linkReply(session: string, reply: string, event: Record<string,unknown>, replyTaskId: number) {
    const parent = explicitReplyParent(reply, event);
    if (!parent) return; // Never infer ancestry from event ordering.
    this.store.sql.exec("INSERT OR IGNORE INTO native_reply_parents VALUES (?,?,?,?)", session,reply,parent,replyTaskId);
    this.linkDescendants(session,parent);
  }

  private linkDescendants(session: string, parent: string) {
    const candidates = this.store.sql.exec<{ id:number }>(`SELECT task_id id FROM native_turns WHERE session=? AND muse_message=? AND receipt_seq IS NOT NULL
      UNION SELECT turn_task_id id FROM native_reply_evidence WHERE session=? AND muse_reply=?`, session,parent,session,parent).toArray();
    if (candidates.length !== 1) return;
    // Persist explicit edges even when the matching receipt arrives later.
    // UNION (not UNION ALL) makes a repeated reply/cycle finite.
    this.store.sql.exec(`WITH RECURSIVE descendants(reply,output) AS (
      SELECT muse_reply,output_task_id FROM native_reply_parents WHERE session=? AND parent=?
      UNION SELECT p.muse_reply,p.output_task_id FROM native_reply_parents p JOIN descendants d ON p.parent=d.reply WHERE p.session=?
    ) INSERT OR IGNORE INTO native_reply_evidence SELECT ?,reply,?,output FROM descendants`,session,parent,session,session,candidates[0].id);
  }

  hasReceipt(taskId: number): boolean {
    return Boolean(this.store.sql.exec("SELECT 1 FROM native_turns WHERE task_id=? AND receipt_seq IS NOT NULL", taskId).toArray().length);
  }

  lastRunnerWasWorking(session: string): boolean {
    return Boolean(this.store.sql.exec("SELECT 1 FROM native_runner_snapshot WHERE session=? AND runner='working'", session).toArray().length);
  }

  stamp(session: string): number {
    return this.store.sql.exec<{ epoch:number }>("SELECT epoch FROM native_turn_epoch WHERE session=?", session).toArray()[0]?.epoch ?? 0;
  }

  terminalObserved(session: string): boolean {
    return this.store.sql.exec<{ runner: string }>("SELECT runner FROM native_runner_snapshot WHERE session=?", session).toArray()[0]?.runner === "terminal";
  }

  /** A status response that raced with another input cannot close it. */
  observe(session: string, stamp: number, raw: unknown, now = Date.now()): Runner {
    const status = object(raw);
    const envelope = object(status.session);
    const reportedId = string(status.session_id) || string(envelope.session_id) || string(envelope.id);
    if (reportedId && reportedId !== session) return "unavailable";
    const value = (string(status.status) || string(envelope.status)).trim().toLowerCase();
    const runner = TERMINAL_STATES.has(value) ? "terminal" : ACTIVE_STATES.has(value) ? "working" : "unavailable";
    if (this.stamp(session) !== stamp) return "unavailable";
    if (runner !== "terminal" || !this.terminalObserved(session)) {
      this.store.sql.exec("INSERT INTO native_runner_snapshot VALUES (?,?,?) ON CONFLICT(session) DO UPDATE SET observed_at=excluded.observed_at,runner=excluded.runner",
        session, now, runner);
    }
    return runner;
  }

  observeMissing(session: string, epoch: number, now = Date.now()) {
    if (this.stamp(session) !== epoch) return;
    this.store.sql.exec(`INSERT INTO native_runner_snapshot VALUES (?,?,'missing')
      ON CONFLICT(session) DO UPDATE SET observed_at=excluded.observed_at,runner=excluded.runner`, session, now);
  }

  /** Call only after a complete history scan that STARTED after observing terminal. */
  settleDrained(session: string, stamp: number, now = Date.now()) {
    if (this.stamp(session) !== stamp || !this.terminalObserved(session)) return;
    this.store.sql.exec(`UPDATE native_turns SET phase='settled',terminal_at=? WHERE session=?
      AND phase IN ('received','unverified') AND receipt_seq IS NOT NULL`, now, session);
    this.store.sql.exec(`UPDATE native_turns SET phase='unverified' WHERE session=?
      AND phase='submitted' AND receipt_seq IS NULL`, session);
  }

  newWork(session: string, now = Date.now()): boolean {
    if (this.store.sql.exec("SELECT 1 FROM native_runner_snapshot WHERE session=? AND runner='working' AND observed_at>=?", session,now-RUNNER_FRESH_MS).toArray().length) return true;
    return Boolean(this.store.sql.exec(`SELECT 1 FROM native_turns n WHERE n.session=? AND n.phase IN ('attempting','submitted','received')
      AND n.input_at>=? LIMIT 1`, session,now-RECENT_TURN_MS).toArray().length);
  }

  anyNewWork(now = Date.now()): boolean {
    return Boolean(this.store.sql.exec(`SELECT 1 FROM native_runner_snapshot WHERE runner='working' AND observed_at>=?
      UNION ALL SELECT 1 FROM native_turns WHERE phase IN ('attempting','submitted','received') AND input_at>=? LIMIT 1`,
      now-RUNNER_FRESH_MS,now-RECENT_TURN_MS).toArray().length);
  }

  channelBusy(channel: string, now = Date.now()): boolean {
    return Boolean(this.store.sql.exec(`SELECT 1 FROM native_runner_snapshot r JOIN native_sessions n ON n.session=r.session
      WHERE json_extract(n.route,'$.channel')=? AND r.runner='working' AND r.observed_at>=?
      UNION ALL SELECT 1 FROM native_turns t JOIN native_sessions n ON n.session=t.session
      WHERE json_extract(n.route,'$.channel')=? AND t.phase IN ('attempting','submitted','received') AND t.input_at>=? LIMIT 1`,
      channel,now-RUNNER_FRESH_MS,channel,now-RECENT_TURN_MS).toArray().length);
  }

  active(now = Date.now()): number {
    return this.store.sql.exec<{count:number}>(`SELECT COUNT(*) count FROM native_runner_snapshot
      WHERE runner='working' AND observed_at>=?`, now-RUNNER_FRESH_MS).one().count;
  }

  counts(now = Date.now()) {
    const day = now - 24 * 60 * 60_000;
    return this.store.sql.exec(`SELECT
      COALESCE(SUM(phase IN ('attempting','submitted') AND input_at>=?),0) waiting_input_receipt,
      COALESCE(SUM(phase='received'),0) input_received,
      COALESCE(SUM(phase='settled'),0) settled,
      COALESCE(SUM(phase='unverified' OR (phase IN ('attempting','submitted') AND input_at<?)),0) unverified,
      (SELECT COUNT(*) FROM native_reply_evidence r JOIN outbound o ON o.task_id=r.output_task_id
        JOIN native_turns t ON t.task_id=r.turn_task_id WHERE o.state='delivered' AND t.input_at>=?) linked_replies_delivered
      FROM native_turns WHERE input_at>=?`, now-RECENT_TURN_MS,now-RECENT_TURN_MS,day,day).one();
  }
}
