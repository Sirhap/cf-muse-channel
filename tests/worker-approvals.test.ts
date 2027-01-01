import { expect, it, vi } from 'vitest';
import { parsePolicy, approvalMatch, pollApprovals } from '../src/approval-policy';
const rules = parsePolicy(JSON.stringify({ rules: [{ host: 'parity.example.com', port: 443, scheme: 'https', methods: ['CONNECT'], thread_ids: ['authorized-task'] }] }));
function record(extra: Record<string, unknown> = {}) {
 return { approval_id: 'request-1', host: 'parity.example.com', port: 443, method: 'CONNECT', scheme: 'tcp', status: 'pending', request_expires_at_ms: Date.now()+60000, runtime_request_trace: {thread_id:'authorized-task'}, ...extra };
}
it('matches actual Muse TLS preconnect shape only within authorized host and task', () => {
 expect(approvalMatch(record(), rules)).toBe(true);
 for (const extra of [{host:'parity.example.com.evil.test'},{host:'evil@parity.example.com'},{port:80},{method:'POST'},{request_expires_at_ms:0},{request_expires_at_ms:Infinity},{runtime_request_trace:{thread_id:'other'}}]) {
  expect(approvalMatch(record(extra),rules)).toBe(false);
 }
 expect(()=>parsePolicy('{"rules":[{"host":"*.example.com"}]}')).toThrow();
});
it('allows secure WebSocket approval for the exact relay host while holding plaintext and other hosts', () => {
 const relayRules=parsePolicy(JSON.stringify({rules:[{host:'muse-demo.example.com',port:443,scheme:'https',methods:['GET','CONNECT']}]}));
 expect(approvalMatch(record({host:'muse-demo.example.com',scheme:'wss',method:'GET'}),relayRules)).toBe(true);
 for(const extra of [{scheme:'ws'},{port:80},{host:'other.example.com'},{method:'POST'}]) {
  expect(approvalMatch(record({host:'muse-demo.example.com',scheme:'wss',method:'GET',...extra}),relayRules)).toBe(false);
 }
});
it('allows POST only when the exact host policy explicitly authorizes it', () => {
 const relayRules=parsePolicy(JSON.stringify({rules:[{host:'muse-demo.example.com',port:443,scheme:'https',methods:['POST']}]}));
 expect(approvalMatch(record({host:'muse-demo.example.com',scheme:'https',method:'POST'}),relayRules)).toBe(true);
 expect(approvalMatch(record({scheme:'https',method:'POST'}),relayRules)).toBe(false);
 expect(approvalMatch(record({host:'muse-demo.example.com',scheme:'https',method:'DELETE'}),relayRules)).toBe(false);
});
it('handles service-process CONNECT approvals without relaxing host, port or task scope', () => {
 const relayRules=parsePolicy(JSON.stringify({rules:[{host:'muse-demo.example.com',port:443,scheme:'https',methods:['CONNECT']}]}));
 const serviceRequest=record({host:'muse-demo.example.com',scheme:'connect',runtime_request_trace:undefined});
 expect(approvalMatch(serviceRequest,relayRules)).toBe(true);
 expect(approvalMatch({...serviceRequest,method:'GET'},relayRules)).toBe(false);
 expect(approvalMatch({...serviceRequest,port:80},relayRules)).toBe(false);
 expect(approvalMatch(record({scheme:'connect',runtime_request_trace:undefined}),rules)).toBe(false);
});
it('persists unknown before sending a Worker-owned approval and never replays it', async () => {
 const states=new Map<string,string>();
 const call=vi.fn(async (path:string,_service?:number,method?:string,body?:unknown) => {
  if(path==='/approvals')return {pending_approvals:[{approval_id:'request-1'}]};
  if(path.endsWith('/decide')) {
   expect(method).toBe('POST'); expect(body).toEqual({decision:'allow_once'});
   expect(states.get('request-1')).toBe('decision_unknown');throw new Error('network ambiguity');
  }
  return {approval:record()};
 });
 const audit={claim:(id:string)=>{if(states.has(id))return false;states.set(id,'decision_unknown');return true;},accepted:(id:string)=>states.set(id,'accepted')};
 expect((await pollApprovals({call},rules,audit)).unknown).toBe(1);
 expect((await pollApprovals({call},rules,audit)).held).toBe(1);
 expect(call.mock.calls.filter(([p])=>p.endsWith('/decide'))).toHaveLength(1);
});
it('requires fresh detail identity and expiry before deciding', async () => {
 const claim=vi.fn();
 const call=vi.fn(async(path:string)=>path==='/approvals'?{pending:[{approval_id:'request-1'}]}:{approval:record({approval_id:'other'})});
 expect((await pollApprovals({call},rules,{claim,accepted:vi.fn()})).held).toBe(1);expect(claim).not.toHaveBeenCalled();
});

it('reaches approvals behind ten persistent holds while respecting the batch limit', async () => {
 const pending = Array.from({length: 11}, (_, i) => ({approval_id: 'id-' + i}));
 const call = vi.fn(async (path: string) => {
  if (path === '/approvals') return {pending};
  if (path.endsWith('/decide')) return {ok: true};
  const id = path.split('/').pop();
  return record({approval_id: id, host: id === 'id-10' ? 'parity.example.com' : 'held.example.com'});
 });
 let cursor = 0;
 const poll = () => pollApprovals({call}, rules, {
  claim: () => true, accepted: vi.fn(), advance: (next: number) => { cursor = next; },
 }, cursor);
 expect((await poll()).held).toBe(10);
 expect((await poll()).approved).toBe(1);
});

it('permits a verified private task on another HTTPS host and rechecks expiry after lookup', async () => {
 const verify = vi.fn(async () => true);
 const claim = vi.fn(() => true);
 const detail = record({host: 'other.example.com'});
 const call = async (path: string) => path === '/approvals' ? {pending: [detail]}
  : path.endsWith('/decide') ? {ok: true} : detail;
 const poll = () => pollApprovals({call}, rules, {claim, accepted: vi.fn(), ownsThread: verify});
 expect((await poll()).approved).toBe(1);
 expect(verify).toHaveBeenCalledWith('authorized-task', undefined);
 const now = vi.spyOn(Date, 'now');
 try {
  verify.mockImplementationOnce(async () => { now.mockReturnValue(detail.request_expires_at_ms); return true; });
  expect((await poll()).held).toBe(1);
 } finally { now.mockRestore(); }
 expect(claim).toHaveBeenCalledTimes(1);
});

it.each([
  { decision: 'allow_once', status: 'approved' },
  { approval: { approval_id: 'other', decision: 'allow_always', status: 'approved' } },
  { record: { approval_id: 'request-1', decision: 'allow_always', status: 'denied' } },
  { ok: false, approval: { approval_id: 'request-1', decision: 'allow_always', status: 'approved' } },
  {},
])('never reports an unconfirmed permanent decision as successful: %j', async response => {
  const accepted = vi.fn();
  const call = vi.fn(async (path: string) => path === '/approvals' ? { pending: [record()] }
    : path.endsWith('/decide') ? response : record());
  expect(await pollApprovals({call}, rules, {claim: () => true, accepted, automaticMode: () => 'allow_always'}))
    .toMatchObject({approved: 0, unknown: 1});
  expect(accepted).not.toHaveBeenCalled();
  expect(call.mock.calls.filter(([path]) => path.endsWith('/decide'))).toHaveLength(1);
});

it('confirms a bare permanent acknowledgement by reading the same approval without replay', async () => {
  let sent = false;
  const call = vi.fn(async (path: string) => {
    if (path === '/approvals') return {pending: [record()]};
    if (path.endsWith('/decide')) { sent = true; return {ok: true}; }
    return {approval: sent ? record({status: 'approved', decision: 'allow_always'}) : record()};
  });
  expect(await pollApprovals({call}, rules, {claim: () => true, accepted: vi.fn(), automaticMode: () => 'allow_always'}))
    .toMatchObject({approved: 1, unknown: 0});
  expect(call.mock.calls.map(([path]) => path)).toEqual(['/approvals','/approvals/request-1','/approvals/request-1/decide','/approvals/request-1']);
});

it('holds session-only private requests in permanent mode without changing explicit policies', async () => {
  const detail = record();
  const audit = {claim: vi.fn(() => true), accepted: vi.fn(), held: vi.fn(),
    ownsThread: vi.fn(async () => true), automaticMode: () => 'allow_always' as const};
  const call = vi.fn(async (path: string) => path === '/approvals' ? {pending: [detail]}
    : path.endsWith('/decide') ? record({status: 'approved', decision: 'allow_always'}) : detail);
  expect(await pollApprovals({call}, [], audit)).toMatchObject({held: 1, approved: 0});
  expect(audit.held).toHaveBeenCalledOnce();
  expect(audit.claim).not.toHaveBeenCalled();
  expect((await pollApprovals({call}, rules, audit)).approved).toBe(1);
  expect((await pollApprovals({call}, 'all', audit)).approved).toBe(1);
  Object.assign(detail.runtime_request_trace, {device_id: 'cf-managed-test'});
  expect((await pollApprovals({call}, [], audit)).approved).toBe(1);
  expect(audit.ownsThread).toHaveBeenLastCalledWith('authorized-task', 'cf-managed-test');
});

it.each(['timeout', 'stale_pending', 'different_id', 'different_mode'] as const)(
  'does not replay a permanent grant after %s on readback, even if the default changes',
  async failure => {
    const accepted = vi.fn();
    const held = vi.fn();
    const claimed = new Set<string>();
    const claim = (id: string) => {
      if (claimed.has(id)) return false;
      claimed.add(id);
      return true;
    };
    let submissions = 0;
    let readback = false;
    const call = async (path: string) => {
      if (path === '/approvals') return {pending: [record()]};
      if (path.endsWith('/decide')) {
        submissions++;
        readback = true;
        return {ok: true};
      }
      if (!readback) return record();
      readback = false;
      if (failure === 'timeout') throw new Error('rpc_timeout');
      return {approval: record({
        approval_id: failure === 'different_id' ? 'another-request' : 'request-1',
        status: failure === 'stale_pending' ? 'pending' : 'approved',
        decision: failure === 'different_mode' ? 'allow_once' : 'allow_always',
      })};
    };
    const audit = {claim, accepted, held};
    expect(await pollApprovals({call}, rules, {...audit, automaticMode: () => 'allow_always'}))
      .toMatchObject({approved: 0, unknown: 1});
    expect(await pollApprovals({call}, rules, {...audit, automaticMode: () => 'allow_once'}))
      .toMatchObject({approved: 0, held: 1});
    expect(readback).toBe(false);
    expect(submissions).toBe(1);
    expect(accepted).not.toHaveBeenCalled();
    expect(held).not.toHaveBeenCalled();
  },
);
