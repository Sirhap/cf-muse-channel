import type { Incoming } from "./protocol";
import type { MuseOwner } from "./muse-owner";
export type TaskState = "queued" | "submitting" | "submitted" | "running" | "unknown" | "succeeded" | "failed" | "cancelled";
export interface Task extends Record<string, SqlStorageValue> {
  id: number; message_id: string; route: string; conversation: string; text: string; state: TaskState;
  session: string | null; baseline: number; result: string | null; created_at: number; generation: number;
}
export interface Outbound extends Record<string, SqlStorageValue> { id: number; task_id: number; route: string; text: string; state: string; }

export function conversationId(message: Incoming): string {
  return JSON.stringify([message.channel, message.account, message.group, message.chat]);
}

// Generated deliveries also live in tasks. They never establish recipient authorization or activity.
const INBOUND_ROUTE = `message_id NOT GLOB 'push:*' AND message_id NOT GLOB 'native:*'
  AND message_id NOT GLOB 'outbox:*' AND message_id NOT GLOB 'fallback:*'
  AND message_id NOT GLOB 'control:*' AND message_id NOT GLOB 'native-probe-*'
  AND json_valid(route) AND json_type(route,'$.group') IN ('true','false', 'integer')
  AND length(json_extract(route,'$.account'))>0 AND length(json_extract(route,'$.sender'))>0
  AND length(json_extract(route,'$.chat'))>0 AND (json_extract(route,'$.channel')='wecom'
    OR (json_extract(route,'$.channel')='weixin' AND length(json_extract(route,'$.context'))>0))`;

export class ManagedStore {
  constructor(readonly sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS config(channel TEXT PRIMARY KEY,value TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY, generation INTEGER NOT NULL DEFAULT 0, session TEXT)");
    sql.exec(`CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL,
      route TEXT NOT NULL, conversation TEXT NOT NULL, generation INTEGER NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL,
      session TEXT, baseline INTEGER NOT NULL DEFAULT 0, result TEXT, created_at INTEGER NOT NULL, UNIQUE(message_id,conversation))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS outbound(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
      route TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', UNIQUE(task_id))`);
    sql.exec("CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    sql.exec("CREATE INDEX IF NOT EXISTS tasks_conversation_state ON tasks(conversation,state,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS tasks_state ON tasks(state,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS tasks_message_id ON tasks(message_id,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS tasks_session_state ON tasks(session,state,id)");
    sql.exec("CREATE INDEX IF NOT EXISTS outbound_state ON outbound(state,id)");
    sql.exec(`CREATE INDEX IF NOT EXISTS pending_outbound_channel
      ON outbound(json_extract(route,'$.channel'),json_extract(route,'$.account'),id) WHERE state='pending'`);
    sql.exec(`CREATE TABLE IF NOT EXISTS inbound_routes(
      channel TEXT NOT NULL, account TEXT NOT NULL, chat TEXT NOT NULL, is_group INTEGER NOT NULL,
      sender TEXT NOT NULL, task_id INTEGER NOT NULL, PRIMARY KEY(channel,account,chat,is_group,sender))`);
    sql.exec("CREATE INDEX IF NOT EXISTS inbound_routes_recent ON inbound_routes(channel,account,task_id DESC)");
    if (!this.get("inbound-routes-v1")) {
      sql.exec(`INSERT OR REPLACE INTO inbound_routes
        SELECT json_extract(route,'$.channel'),json_extract(route,'$.account'),json_extract(route,'$.chat'),
          json_extract(route,'$.group'),json_extract(route,'$.sender'),MAX(id)
        FROM tasks WHERE ${INBOUND_ROUTE} GROUP BY 1,2,3,4,5`);
      this.set("inbound-routes-v1", true);
    }
  }
  get<T>(key: string): T | null {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM metadata WHERE key=?", key).toArray()[0];
    return row ? JSON.parse(row.value) as T : null;
  }
  set(key: string, data: unknown) {
    this.sql.exec("INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, JSON.stringify(data));
  }
  setOutboundFiles(taskId: number, files: string[], owner: MuseOwner) {
    this.set("outbound-files:" + taskId, files);
    this.set("outbound-owner:" + taskId, owner);
  }
  ingest(message: Incoming): Task | null {
    const conversation = conversationId(message);
    this.sql.exec("INSERT OR IGNORE INTO conversations(id) VALUES (?)", conversation);
    const { generation } = this.sql.exec<{ generation: number }>("SELECT generation FROM conversations WHERE id=?", conversation).one();
    const rows = this.sql.exec<Task>(`INSERT OR IGNORE INTO tasks(message_id,route,conversation,generation,text,state,created_at)
      VALUES (?,?,?,?,?,'queued',?) RETURNING *`, message.id, JSON.stringify(message), conversation, generation, message.text, Date.now()).toArray();
    const task = rows[0];
    if (!task) return null;
    this.sql.exec(`INSERT INTO inbound_routes SELECT ?,?,?,?,?,id FROM tasks WHERE id=? AND ${INBOUND_ROUTE}
      ON CONFLICT(channel,account,chat,is_group,sender) DO UPDATE SET task_id=excluded.task_id`,
      message.channel, message.account, message.chat, Number(message.group), message.sender, task.id);
    return task;
  }
  complete(task: Task, text: string, state: TaskState = "succeeded") {
    const current = this.task(task.id);
    if (["succeeded", "failed", "cancelled"].includes(current.state)) {
      if (current.state !== state || current.result !== text) throw new Error("result_already_committed");
      return;
    }
    this.sql.exec("INSERT OR IGNORE INTO outbound(task_id,route,text) VALUES (?,?,?)", task.id, task.route, text);
    this.sql.exec("UPDATE tasks SET state=?,result=? WHERE id=?", state, text, task.id);
  }
  task(id: number) { return this.sql.exec<Task>("SELECT * FROM tasks WHERE id=?", id).one(); }

  private failoverKey(conversation: string,
                      generation: number): string {
    return `failover:${generation}:${conversation}`;
  }

  waitForFailover(task: Task,
                  account: string,
                  temporary: boolean): void {
    if (this.task(task.id).state !== "queued") return;
    const key = this.failoverKey(task.conversation, task.generation);
    const notified = this.get<string>(key);
    this.set(key, account);
    if (!temporary) {
      this.complete(task, "当前 Muse 会话无法接续。这条消息未提交。请先发 /new，再发消息，由账号池选择备用账号。", "failed");
      return;
    }
    if (notified) return;
    const route = JSON.parse(task.route) as Incoming;
    const notice = this.ingest({ ...route, id: `control:failover:${task.id}` });
    if (notice) this.complete(notice, "当前 Muse 会话暂时无法接续，消息尚未提交。可以等待重连，或先发 /new，再发消息切到备用账号。");
  }

  excludedAccount(task: Task): string | undefined {
    return this.get<string>("excluded:" + this.failoverKey(task.conversation, task.generation)) ?? undefined;
  }

  clearFailover(task: Task): void {
    this.sql.exec("DELETE FROM metadata WHERE key=?", this.failoverKey(task.conversation, task.generation));
  }
  candidate(): Task | null {
    // Explicit approval commands can unblock Muse work while ordinary input is waiting for a retry.
    return this.sql.exec<Task>(`SELECT t.* FROM tasks t WHERE t.state='queued' AND NOT EXISTS (
      SELECT 1 FROM tasks blocked JOIN metadata m ON m.key='task-error:' || blocked.id
      WHERE blocked.conversation=t.conversation AND blocked.generation=t.generation AND blocked.state='queued' AND blocked.id<=t.id
        AND (blocked.id=t.id OR json_extract(t.route,'$.typedApprovalCommand') IS NULL)
        AND json_extract(m.value,'$.retry_after')>?) ORDER BY coalesce(json_extract(t.route,'$.typedApprovalCommand'),0) DESC,t.id LIMIT 1`, Date.now()).toArray()[0] ?? null;
  }
  command(task: Task): string | null {
    const word = task.text.trim();
    if (word === "/ping") return "pong · CF 网关运行中";
    if (word === "/help") return "/ping 连通检查\n/status 连接状态\n/new 新会话\n/stop 向 Muse 请求停止\n/approvals [账号ID] 查看待审批（限审批人员私聊）\n/approve <账号ID> <审批ID> 放行一次（限审批人员私聊）\n/help 命令表\n消息直接交给 Muse 原生处理。";
    if (word === "/unsupported-media") return "这条媒体消息暂不支持解析（或缺少可下载附件），请改发文字、图片或常规文件。";
    if (word === "/voice-empty") return "没听清这段语音，请再发一次语音或改发文字。";
    if (word === "/new") {
      const account = this.get<string>(this.failoverKey(task.conversation, task.generation));
      if (account) {
        this.set("excluded:" + this.failoverKey(task.conversation, task.generation + 1), account);
        // Once the user chooses a new session, do not deliver queued messages from the previous one later.
        this.sql.exec("UPDATE tasks SET state='failed',result=? WHERE conversation=? AND generation=? AND state='queued' AND id<>?",
          "已切换会话，旧消息未提交。", task.conversation, task.generation, task.id);
        this.clearFailover(task);
      }
      this.sql.exec("UPDATE conversations SET generation=generation+1,session=NULL WHERE id=?", task.conversation);
      return account ? "已开启新会话。下一条消息将由账号池尝试备用账号。" : "已开启新会话。";
    }
    if (word === "/queue") return "CF 不设置对话执行队列，消息由 Muse 原生处理。";
    if (word === "/status") return "CF 渠道已连接，消息直接交给 Muse 原生处理。";
    if (word === "/stop") return null; // Requires remote cancellation in the runtime.
    return null;
  }
}
