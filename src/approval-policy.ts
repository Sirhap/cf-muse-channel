export const APPROVAL_EVENTS_HEADER = "X-Muse-Approval-Events";
export const APPROVAL_BATCH_SIZE = 10;
export const APPROVAL_MODE_PATH = "/admin/approvals/mode";
export const MANUAL_APPROVAL_LIST = "/admin/approvals/pending";
export const APPROVAL_AFTER_HEADER = "X-Muse-Approval-After";
export const APPROVAL_LIMIT_HEADER = "X-Muse-Approval-Limit";
const APPROVAL_ID_PATTERN = '[A-Za-z0-9_.:-]{1,160}';
const APPROVAL_ID = new RegExp(`^${APPROVAL_ID_PATTERN}$`);
export const MANUAL_APPROVAL_ALLOW = new RegExp(`^/admin/approvals/(${APPROVAL_ID_PATTERN})/(allow|allow-always)$`);
export const APPROVAL_COMMAND = /^\/(?:approve|approvals)(?:\s|$)/;

export function validApprovalId(id: unknown): id is string {
  return typeof id === 'string' && APPROVAL_ID.test(id) && id !== '.' && id !== '..';
}

export interface ApprovalRule { host: string; port: 443; methods: string[]; thread_ids?: string[] }
export function parsePolicy(value: string | undefined): ApprovalRule[] {
  if (!value) return [];
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { rules?: unknown }).rules)) throw new Error('invalid_approval_policy');
  const rules = (parsed as { rules: unknown[] }).rules;
  if (rules.length > 30) throw new Error('approval_policy_limit');
  return rules.map((item) => {
    const rule = item as Record<string, unknown>;
    if (!rule || typeof rule.host !== 'string' || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(rule.host)
      || rule.host.includes('..') || rule.host.length > 253 || rule.port !== 443 || rule.scheme !== 'https'
      || !Array.isArray(rule.methods) || !rule.methods.length || rule.methods.some((m) => !['GET', 'HEAD', 'CONNECT', 'POST'].includes(m))
      || (rule.thread_ids !== undefined && (!Array.isArray(rule.thread_ids) || !rule.thread_ids.length || rule.thread_ids.some((id) => typeof id !== 'string' || !id)))) {
      throw new Error('invalid_approval_policy');
    }
    return { host: rule.host, port: 443, methods: rule.methods as string[], thread_ids: rule.thread_ids as string[] | undefined };
  });
}
export function unwrapRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const inner = record.approval ?? record.record;
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? inner as Record<string, unknown> : record;
}
export function approvalMatch(record: Record<string, unknown>, rules: ApprovalRule[], now = Date.now()): boolean {
  if (!validApprovalId(record.approval_id)
    || (record.status !== undefined && !['pending', 'awaiting_approval'].includes(String(record.status)))
    || typeof record.request_expires_at_ms !== 'number' || !Number.isFinite(record.request_expires_at_ms) || record.request_expires_at_ms <= now
    || typeof record.host !== 'string' || record.host !== record.host.trim() || /[/@%?#:]/.test(record.host)) return false;
  const host = record.host.toLowerCase().replace(/\.$/, '');
  const port = typeof record.port === 'string' && /^\d+$/.test(record.port) ? Number(record.port) : record.port;
  const scheme = typeof record.scheme === 'string' ? record.scheme.toLowerCase() : '';
  const method = typeof record.method === 'string' ? record.method.toUpperCase() : '';
  if (!(scheme === 'https' || scheme === 'wss' || scheme === 'tls'
    || (['tcp', 'connect'].includes(scheme) && method === 'CONNECT' && port === 443))) return false;
  const trace = record.runtime_request_trace as { thread_id?: unknown } | undefined;
  return rules.some((rule) => host === rule.host && port === rule.port && rule.methods.includes(method)
    && (!rule.thread_ids || (typeof trace?.thread_id === 'string' && rule.thread_ids.includes(trace.thread_id))));
}
export interface ApprovalRpc { call(path: string, service?: number, method?: string, body?: unknown): Promise<unknown> }
export interface HeldApproval {
  id: string;
  host: string;
  port: number;
  method: string;
  scheme: string;
  expiresAt: number;
}
export type ApprovalMode = 'allow_once' | 'allow_always';
export interface DecisionAudit {
  claim(id: string, host: string, port: number, mode: ApprovalMode): boolean;
  accepted(id: string): void;
  automaticMode?(): ApprovalMode | Promise<ApprovalMode>;
  advance?(next: number): void;
  incomplete?(): void;
  ownsThread?(thread: string, device?: string): Promise<boolean>;
  held?(approval: HeldApproval): void;
}
export type ApprovalDecisionState = 'rpc_accepted' | 'decision_unknown';

/** Display only bounded fields from the Sentinel record, including targets outside the auto-allow policy. */
export function pendingApproval(record: Record<string, unknown>): HeldApproval | null {
  const id = record.approval_id;
  const host = record.host;
  const port = typeof record.port === 'string' && /^\d+$/.test(record.port) ? Number(record.port) : record.port;
  const expiresAt = record.request_expires_at_ms;
  if (!validApprovalId(id)
    || (record.status !== undefined && record.status !== 'pending' && record.status !== 'awaiting_approval')
    || typeof host !== 'string' || !/^[A-Za-z0-9.:[\]-]{1,253}$/.test(host)
    || typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535
    || typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > 8.64e15) return null;
  const method = typeof record.method === 'string' && /^[A-Za-z]{1,24}$/.test(record.method) ? record.method.toUpperCase() : 'UNKNOWN';
  const scheme = typeof record.scheme === 'string' && /^[a-z][a-z0-9+.-]{0,23}$/i.test(record.scheme) ? record.scheme.toLowerCase() : 'unknown';
  return { id, host, port, method, scheme, expiresAt };
}

function confirmedDecision(result: unknown, id: string, mode: ApprovalMode): boolean {
  const envelope = result as Record<string, unknown>;
  const detail = unwrapRecord(result);
  for (const row of [envelope, detail]) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.error || row.ok === false
      || (row.approval_id !== undefined && row.approval_id !== id)
      || (row.decision !== undefined && row.decision !== mode)
      || (row.status !== undefined && row.status !== 'approved')) throw new Error('conflicting_approval');
  }
  return (detail.approval_id === id && detail.decision === mode && detail.status === 'approved')
    || (mode === 'allow_once' && envelope.ok === true);
}

/** Reuse the same per-account, durable claim for automated and manual decisions. */
export async function submitApproval(rpc: ApprovalRpc,
                                  approval: Pick<HeldApproval, 'id' | 'host' | 'port'>,
                                  audit: DecisionAudit, mode: ApprovalMode = 'allow_once'): Promise<ApprovalDecisionState | 'already_attempted'> {
  if (!audit.claim(approval.id, approval.host, approval.port, mode)) return 'already_attempted';
  try {
    const path = '/approvals/' + encodeURIComponent(approval.id);
    const result = await rpc.call(path + '/decide', 1, 'POST', { decision: mode });
    // A generic acknowledgement does not prove a permanent grant. Never repeat the POST.
    if (!confirmedDecision(result, approval.id, mode)
      && !confirmedDecision(await rpc.call(path, 1), approval.id, mode)) return 'decision_unknown';
    audit.accepted(approval.id);
    return 'rpc_accepted';
  } catch {
    return 'decision_unknown';
  }
}

export async function pendingApprovalRows(rpc: ApprovalRpc, incomplete?: () => void): Promise<unknown[]> {
  const response = unwrapRecord(await rpc.call('/approvals', 1));
  const rows = response.pending_approvals ?? response.pending;
  // Preserve the legacy empty-list result, but only an explicit, complete list can slow polling.
  if (rows == null || response.has_more === true || response.ok === false) incomplete?.();
  if (rows == null) return [];
  if (!Array.isArray(rows)) throw new Error('invalid_approval_response');
  return rows;
}
/** Only trusted Sentinel trace fields can link an approval to a managed private chat. */
async function approvalEligibility(detail: Record<string, unknown>, rules: ApprovalRule[] | "all", audit: DecisionAudit) {
  // All targets still require a live network approval with a valid ID, host and port.
  if (rules === "all") return pendingApproval(detail) !== null;
  if (approvalMatch(detail, rules)) return true;
  const trace = detail.runtime_request_trace as { thread_id?: unknown; session_id?: unknown; device_id?: unknown } | undefined;
  const thread = trace?.thread_id ?? trace?.session_id;
  const device = trace?.device_id;
  if (device != null && !validApprovalId(device)) return false;
  const item = pendingApproval(detail);
  if (!audit.ownsThread || !item || !validApprovalId(thread)
    || (trace?.session_id !== undefined && trace.session_id !== thread)) return false;
  const host = item.host.toLowerCase().replace(/\.$/, '');
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)) return false;
  const privateRule: ApprovalRule = { host, port: 443, methods: ['GET', 'HEAD', 'CONNECT', 'POST'] };
  if (!approvalMatch(detail, [privateRule]) || !await audit.ownsThread(thread, device ?? undefined)
    || item.expiresAt <= Date.now()) return false;
  return device ? true : 'session_only';
}

/** Fresh detail, configured policy, durable unknown-before-send. There is deliberately no replay branch. */
export async function pollApprovals(rpc: ApprovalRpc, rules: ApprovalRule[] | "all", audit: DecisionAudit, cursor = 0) {
  const rows = await pendingApprovalRows(rpc, audit.incomplete);
  const outcome = { pending: rows.length, approved: 0, held: 0, unknown: 0 };
  const deadline = Date.now() + 40000;
  for (let i = 0; i < Math.min(rows.length, APPROVAL_BATCH_SIZE); i++) {
    if (Date.now() > deadline) break;
    const index = (cursor + i) % rows.length;
    // Advance before the detail RPC so a repeatedly failing row cannot block its successors.
    audit.advance?.((index + 1) % rows.length);
    const id = unwrapRecord(rows[index]).approval_id;
    if (!validApprovalId(id)) { audit.incomplete?.(); outcome.held++; continue; }
    const detail = unwrapRecord(await rpc.call(`/approvals/${encodeURIComponent(id)}`, 1));
    if (detail.approval_id !== id) { audit.incomplete?.(); outcome.held++; continue; }
    const eligible = await approvalEligibility(detail, rules, audit);
    const mode = eligible ? await audit.automaticMode?.() ?? 'allow_once' : null;
    if (!mode || (eligible === 'session_only' && mode === 'allow_always')) {
      outcome.held++;
      // The notification may be used for manual approval, so display the same validated target as the admin page.
      const held = pendingApproval(detail);
      if (held?.id === id) audit.held?.(held);
      continue;
    }
    if (Number(detail.request_expires_at_ms) <= Date.now()) { outcome.held++; continue; }
    const state = await submitApproval(rpc, { id, host: String(detail.host), port: Number(detail.port) }, audit, mode);
    if (state === 'rpc_accepted') outcome.approved++;
    else if (state === 'decision_unknown') outcome.unknown++;
    else outcome.held++;
  }
  return outcome;
}
