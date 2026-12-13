/** Durable totals avoid scanning the historical audit on each 30s poll. */
export function initializeApprovalTotals(storage: DurableObjectStorage) {
  const sql = storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS approval_totals (state TEXT PRIMARY KEY, count INTEGER NOT NULL)");
  if (sql.exec("SELECT 1 FROM approval_totals WHERE state=''").toArray().length) return;
  storage.transactionSync(() => {
    sql.exec("INSERT INTO approval_totals SELECT state,COUNT(*) FROM approval_decisions GROUP BY state");
    // Empty state is reserved as the migration marker.
    sql.exec("INSERT INTO approval_totals VALUES ('',0)");
    sql.exec(`CREATE TRIGGER IF NOT EXISTS approval_totals_insert AFTER INSERT ON approval_decisions BEGIN
      INSERT INTO approval_totals VALUES (NEW.state,1) ON CONFLICT(state) DO UPDATE SET count=count+1;
    END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS approval_totals_delete AFTER DELETE ON approval_decisions BEGIN
      UPDATE approval_totals SET count=count-1 WHERE state=OLD.state;
    END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS approval_totals_update AFTER UPDATE OF state ON approval_decisions
      WHEN OLD.state<>NEW.state BEGIN
      UPDATE approval_totals SET count=count-1 WHERE state=OLD.state;
      INSERT INTO approval_totals VALUES (NEW.state,1) ON CONFLICT(state) DO UPDATE SET count=count+1;
    END`);
  });
}
