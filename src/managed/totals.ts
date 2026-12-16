type Ledger = "tasks" | "outbound";

/** Backfill once, then keep state counts in the same SQLite transaction as every ledger write. */
export function initializeManagedTotals(storage: DurableObjectStorage) {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS managed_totals (ledger TEXT, state TEXT, count INTEGER NOT NULL, PRIMARY KEY(ledger,state))");
  if (sql.exec("SELECT 1 FROM managed_totals WHERE ledger='' AND state='v1'").toArray().length) return;
  storage.transactionSync(() => {
    for (const ledger of ["tasks", "outbound"] as const) {
      sql.exec(`INSERT INTO managed_totals SELECT '${ledger}',state,COUNT(*) FROM ${ledger} GROUP BY state`);
      const increment = `INSERT INTO managed_totals VALUES ('${ledger}',NEW.state,1)
        ON CONFLICT(ledger,state) DO UPDATE SET count=count+1;`;
      const decrement = `UPDATE managed_totals SET count=count-1 WHERE ledger='${ledger}' AND state=OLD.state;`;
      sql.exec(`CREATE TRIGGER ${ledger}_total_insert AFTER INSERT ON ${ledger} BEGIN ${increment} END`);
      sql.exec(`CREATE TRIGGER ${ledger}_total_delete AFTER DELETE ON ${ledger} BEGIN ${decrement} END`);
      sql.exec(`CREATE TRIGGER ${ledger}_total_update AFTER UPDATE OF state ON ${ledger}
        WHEN OLD.state<>NEW.state BEGIN ${decrement} ${increment} END`);
    }
    sql.exec("INSERT INTO managed_totals VALUES ('','v1',0)");
  });
}

export function managedTotals(sql: SqlStorage, ledger: Ledger) {
  return sql.exec<{ state: string; count: number }>(
    "SELECT state,count FROM managed_totals WHERE ledger=? AND count>0 ORDER BY state", ledger);
}

/** Deployment checks include historical submissions. Missing or mismatched evidence must block a reset. */
export function resetSafety(sql: SqlStorage) {
  return sql.exec(`SELECT COUNT(*) AS unsettled_submitted FROM tasks t
    WHERE t.state='submitted' AND NOT EXISTS (
      SELECT 1 FROM native_turns n WHERE n.task_id=t.id AND n.session=t.session
        AND n.phase='settled' AND n.receipt_seq IS NOT NULL AND n.terminal_at IS NOT NULL
    )`).one();
}
