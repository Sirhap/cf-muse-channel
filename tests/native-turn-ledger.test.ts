import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { ManagedStore } from "../src/managed/store";
import { NativeConversations } from "../src/managed/native";
import type { Incoming } from "../src/managed/protocol";
import type { MuseTransport } from "../src/managed/muse-owner";
import type { MuseRpc } from "../src/noise";

const incoming=(id:string): Incoming=>({id,text:"same fixture",channel:"weixin",account:"fixture",chat:"fixture",sender:"fixture",group:false,context:"fixture"});
const owner={account:"primary-account",vm:"test-vm"};

function fixture(state:DurableObjectState) {
  const store=new ManagedStore(state.storage.sql);
  let history:Record<string,unknown>[]=[];
  let status:()=>Promise<unknown>=async()=>({session_id:"muse-fixture-session",status:"completed"});
  const open=vi.fn(async()=>1);
  let transport: MuseTransport="cookie";
  let historyError: string | undefined;
  const historyReads=vi.fn();
  const client={open,call:async(path:string)=>{
    if (path==="/session/start") return {session_id:"muse-fixture-session"};
    if (path.startsWith("/api/session/list/")) return status();
    historyReads();
    if (historyError) throw new Error(historyError);
    const after=Number(new URL("https://fixture.invalid"+path).searchParams.get("after_seq")||0);
    return {chat_events:history.filter(e=>Number(e.seq)>after),has_more:false};
  }} as unknown as MuseRpc;
  const create=()=>new NativeConversations(store,(op)=>op(client,owner,transport),(op)=>state.storage.transactionSync(op),()=>{},async()=>[owner.account]);
  const native=create();
  return {native,store,open,create,historyReads,configure:(mode:MuseTransport,error?:string)=>{transport=mode;historyError=error},history:(v:Record<string,unknown>[])=>{history=v},setStatus:(s:()=>Promise<unknown>)=>{status=s}};
}
const sessionId="muse-fixture-session";
const reply=(id:string,seq:number,parent?:string)=>({event_name:"message.assistant",seq,message_id:id,payload:{status:"completed",display_text:"fixture response "+id,parent_message_id:parent}});

it("uses the Muse device receipt and explicit reply ancestry; never guesses a parent for merged or intermediate replies", async()=>{
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-parent"),async(_do,state)=>{
    const f=fixture(state);
    const first=f.store.ingest(incoming("first"))!;
    const second=f.store.ingest(incoming("second"))!;
    await f.native.forward(first); await f.native.forward(second);
    const device=(id:number)=>f.store.get("device:"+id);
    const echoed=(id:number,seq:number,mid:string)=>({seq,event_name:"message.user",message_id:mid,payload:{display_text:"same fixture",metadata:{client_device_id:device(id)}}});
    f.history([echoed(first.id,1,"m-a"),echoed(second.id,2,"m-b"),reply("merged",3),reply("explicit",4,"m-b"),reply("followup",5,"explicit")]);
    const binding=f.native.session(sessionId)!;
    await f.native.collect(binding); await f.native.collect(binding);
    expect(f.store.sql.exec("SELECT phase,receipt_seq FROM native_turns ORDER BY task_id").toArray()).toEqual([{phase:"received",receipt_seq:1},{phase:"received",receipt_seq:2}]);
    expect(f.store.sql.exec("SELECT muse_reply,turn_task_id FROM native_reply_evidence ORDER BY muse_reply").toArray()).toEqual([{muse_reply:"explicit",turn_task_id:second.id},{muse_reply:"followup",turn_task_id:second.id}]);
    expect(f.store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(3);
    expect(f.native.turns.counts()).toMatchObject({linked_replies_delivered:0});
    f.store.sql.exec("UPDATE outbound SET state='delivered' WHERE task_id IN (SELECT output_task_id FROM native_reply_evidence)");
    expect(f.native.turns.counts()).toMatchObject({linked_replies_delivered:2});
    expect(f.open).toHaveBeenCalledTimes(2);
  });
});

it("settles only received turns after a history scan that starts after verified terminal, including a late output after restart",async()=>{
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-drain-restart"),async(_do,state)=>{
    const f=fixture(state);
    const received=f.store.ingest(incoming("received"))!;
    const unknown=f.store.ingest(incoming("unverified"))!;
    await f.native.forward(received);
    f.open.mockRejectedValueOnce(Error("synthetic disconnect during write"));
    await f.native.forward(unknown);
    const input={seq:1,event_name:"message.user",message_id:"received-id",payload:{display_text:"same fixture",metadata:{client_device_id:f.store.get("device:"+received.id)}}};
    f.history([input]);
    await f.native.collect(f.native.session(sessionId)!);
    expect(await f.native.refreshActivity(f.native.session(sessionId)!)).toBe(true);
    expect(f.store.sql.exec("SELECT phase FROM native_turns WHERE task_id=?",received.id).one().phase).toBe("received");
    const restarted=f.create();
    f.history([input,reply("late",2,"received-id")]);
    await restarted.collect(restarted.session(sessionId)!);
    expect(f.store.sql.exec("SELECT phase FROM native_turns ORDER BY task_id").toArray()).toEqual([{phase:"settled"},{phase:"unverified"}]);
    expect(f.store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(1);
    expect(f.store.task(unknown.id).state).toBe("unknown");
    expect(f.open).toHaveBeenCalledTimes(2);
  });
});

it("rejects a stale terminal snapshot when another input arrives, even if its task ID is smaller",async()=>{
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-epoch"),async(_do,state)=>{
    const f=fixture(state);
    const old=f.store.ingest(incoming("earlier-id"))!;
    const newer=f.store.ingest(incoming("later-id"))!;
    await f.native.forward(newer);
    let answer!:(v:unknown)=>void;
    let requested!:()=>void;
    const response=new Promise(r=>{answer=r});
    const called=new Promise<void>(r=>{requested=r});
    f.setStatus(()=>{requested();return response});
    const stale=f.native.refreshActivity(f.native.session(sessionId)!);
    await called;
    await f.native.forward(old);
    answer({session_id:sessionId,status:"completed"});
    expect(await stale).toBe(false);
    expect(f.native.turns.terminalObserved(sessionId)).toBe(false);
    expect(f.store.sql.exec("SELECT phase FROM native_turns ORDER BY task_id").toArray()).toEqual([{phase:"submitted"},{phase:"submitted"}]);
  });
});

it("matches receipts across a burst larger than twenty without re-sending inputs",async()=>{
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-burst"),async(_do,state)=>{
    const f=fixture(state);
    const events=[];
    for(let i=0;i<26;i++){
      const task=f.store.ingest(incoming("input-"+i))!;
      await f.native.forward(task);
      events.push({seq:i+1,event_name:"message.user",message_id:"id-"+i,payload:{display_text:"same fixture",
        metadata:{client_device_id:f.store.get("device:"+task.id)}}});
    }
    f.history(events);
    await f.native.collect(f.native.session(sessionId)!);
    expect(f.store.sql.exec("SELECT COUNT(*) c FROM native_turns WHERE phase='received'").one().c).toBe(26);
    expect(f.open).toHaveBeenCalledTimes(26);
  });
});

it("links explicit ancestry when the original input receipt is discovered after output capture", async () => {
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-late-device"), async (_do,state)=>{
    const f=fixture(state);
    const input=f.store.ingest(incoming("unknown-during-send"))!;
    f.open.mockRejectedValueOnce(Error("synthetic interrupted send"));
    await f.native.forward(input);
    const device=f.store.get<string>("device:"+input.id)!;
    const lateEcho={seq:1,event_name:"message.user",message_id:"late-ack",payload:{display_text:"same fixture",metadata:{client_device_id:device}}};
    f.history([reply("captured-first",2,"late-ack"),reply("nested",3,"captured-first")]);
    await f.native.collect(f.native.session(sessionId)!);
    expect(f.store.sql.exec("SELECT * FROM native_reply_evidence").toArray()).toHaveLength(0);
    // A lookup/reconciliation exposes the confirmed receipt independently from
    // the output cursor, already advanced by the two assistant messages.
    state.storage.transactionSync(()=>f.native.turns.receive(f.store.task(input.id),device,lateEcho.seq,lateEcho.message_id));
    expect(f.store.sql.exec("SELECT muse_reply,turn_task_id FROM native_reply_evidence ORDER BY muse_reply").toArray())
      .toEqual([{muse_reply:"captured-first",turn_task_id:input.id},{muse_reply:"nested",turn_task_id:input.id}]);
    expect(f.store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(2);
    expect(f.open).toHaveBeenCalledTimes(1);
  });
});

it("backfills receipts without promoting a historical legacy waiting bit into active Muse work", async () => {
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-legacy-migration"), async (_do,state)=>{
    const f=fixture(state);
    const input=f.store.ingest(incoming("legacy-test"))!;
    await f.native.forward(input);
    const previous=Date.now()-2*86400_000;
    f.store.sql.exec("UPDATE tasks SET created_at=? WHERE id=?",previous,input.id);
    f.store.sql.exec("UPDATE native_sessions SET awaiting=1,history_retry_at=0 WHERE session=?",sessionId);
    f.store.sql.exec("DELETE FROM native_turns");
    f.store.sql.exec("DELETE FROM metadata WHERE key='native-turn-ledger-v1'");
    f.store.set("native-input:"+input.id,{sending_at:previous,confirmed_at:previous+1000,event_seq:7});
    const restarted=f.create();
    expect(restarted.turns.active()).toBe(0);
    expect(restarted.turns.newWork(sessionId)).toBe(false);
    expect(restarted.session(sessionId)?.history_retry_at).toBe(1);
    expect(f.store.sql.exec("SELECT receipt_seq FROM native_turns WHERE task_id=?",input.id).one().receipt_seq).toBe(7);
    f.create();
    expect(f.store.sql.exec("SELECT COUNT(*) c FROM native_turns").one().c).toBe(1);
    expect(f.open).toHaveBeenCalledTimes(1);
  });
});

it("preserves a real receipt that arrives before the transport reports a disconnect", async () => {
  await runInDurableObject(env.MOBILE.getByName("turn-evidence-ack-before-disconnect"), async (_do,state)=>{
    const f=fixture(state);
    const input=f.store.ingest(incoming("race"))!;
    let entered!:()=>void;
    let rejectWrite!:(error:Error)=>void;
    const waiting=new Promise<void>(resolve=>{entered=resolve});
    const write=new Promise<number>((_ok,fail)=>{rejectWrite=fail});
    f.open.mockImplementationOnce(async()=>{entered();return write});
    const work=f.native.forward(input);
    await waiting;
    expect(f.store.task(input.id).state).toBe("submitting");
    f.history([{seq:1,event_name:"message.user",message_id:"receipt-before-disconnect",
      payload:{display_text:"same fixture",metadata:{client_device_id:f.store.get("device:"+input.id)}}}]);
    await f.native.collect(f.native.session(sessionId)!);
    rejectWrite(Error("synthetic disconnect after native acknowledgement"));
    expect(await work).toBe(sessionId);
    expect(f.store.task(input.id).state).toBe("submitted");
    expect(f.store.sql.exec("SELECT phase,receipt_seq FROM native_turns WHERE task_id=?",input.id).one()).toEqual({phase:"received",receipt_seq:1});
    expect(f.open).toHaveBeenCalledTimes(1);
  });
});

it("backs off a Gadget history ACL denial across restart; a verified runner does not drain unread history", async()=>{
  await runInDurableObject(env.MOBILE.getByName("gadget-history-acl"),async(_do,state)=>{
    const f=fixture(state);
    f.configure("gadget","rpc_http_403");
    const task=f.store.ingest(incoming("denied"))!;
    await f.native.forward(task);
    const b=f.native.session(sessionId)!;
    expect(await f.native.collect(b)).toBe(false);
    const denied=f.native.session(sessionId)!;
    expect(denied).toMatchObject({cursor:0,gadget_history_denied:1,history_more:0,last_checked:0});
    expect(denied.history_retry_at).toBeGreaterThan(Date.now());
    expect(await f.native.refreshActivity(denied)).toBe(true);
    const restarted=f.create();
    expect(await restarted.collect(denied)).toBe(false);
    expect(f.historyReads).toHaveBeenCalledTimes(1);
    expect(f.store.sql.exec("SELECT phase FROM native_turns WHERE task_id=?",task.id).one()).toEqual({phase:"submitted"});
    await restarted.forward(f.store.ingest(incoming("next"))!);
    expect(restarted.session(sessionId)?.history_retry_at).toBe(denied.history_retry_at);
    expect(f.open).toHaveBeenCalledTimes(2);
  });
});

it("accepts scoped Gadget receipts and one explicitly linked final reply, then safely resumes history", async()=>{
  await runInDurableObject(env.MOBILE.getByName("gadget-proof-and-history"),async(_do,state)=>{
    const f=fixture(state);
    f.configure("gadget","rpc_http_403");
    const task=f.store.ingest(incoming("gadget-live"))!;
    f.open.mockRejectedValueOnce(Error("test socket disconnected after the send"));
    await f.native.forward(task);
    await f.native.collect(f.native.session(sessionId)!);
    const input={event:"message.user",payload:{session_id:sessionId,message_id:"genuine-input",
      display_text:"same fixture",metadata:{client_device_id:f.store.get("device:"+task.id)}}};
    const done={event:"delta.message_done",seq:73,payload:{session_id:sessionId,message_id:"genuine-reply",
      reply_to_message_id:"genuine-input",display_text:"final fixture reply"}};
    expect(f.native.captureGadgetEvent(sessionId,{...owner,vm:"other"},input)).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,{...input,payload:{...input.payload,session_id:"other"}})).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,done)).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,input)).toBe(true);
    expect(f.store.task(task.id).state).toBe("submitted");
    expect(f.native.captureGadgetEvent(sessionId,owner,{...done,event:"delta.text_append"})).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,{...done,payload:{...done.payload,reply_to_message_id:"genuine-reply"}})).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,{...done,payload:{...done.payload,parent_message_id:"another-input"}})).toBe(false);
    expect(f.native.captureGadgetEvent(sessionId,owner,done)).toBe(true);
    expect(f.create().captureGadgetEvent(sessionId,owner,done)).toBe(false);
    expect(f.store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(1);
    expect(f.native.session(sessionId)?.cursor).toBe(0);
    expect(f.store.sql.exec("SELECT phase FROM native_turns WHERE task_id=?",task.id).one()).toEqual({phase:"received"});

    f.store.sql.exec("UPDATE native_sessions SET history_retry_at=1 WHERE session=?",sessionId);
    f.configure("cookie");
    f.history([reply("genuine-reply",2,"genuine-input")]);
    await f.native.collect(f.native.session(sessionId)!);
    expect(f.native.session(sessionId)).toMatchObject({cursor:2,gadget_history_denied:0,history_retry_at:0});
    expect(f.store.sql.exec("SELECT id FROM outbound").toArray()).toHaveLength(1);
    expect(f.open).toHaveBeenCalledTimes(1);
  });
});

it("does not treat Cookie permission failures or missing Gadget history as a Gadget ACL capability", async()=>{
  await runInDurableObject(env.MOBILE.getByName("gadget-history-missing"),async(_do,state)=>{
    const f=fixture(state);
    await f.native.forward(f.store.ingest(incoming("not-acl"))!);
    const b=f.native.session(sessionId)!;
    f.configure("cookie","rpc_http_403");
    await expect(f.native.collect(b)).rejects.toThrow("rpc_http_403");
    f.configure("gadget","rpc_http_404");
    await expect(f.native.collect(b)).rejects.toThrow("rpc_http_404");
    expect(f.native.session(sessionId)).toMatchObject({cursor:0,gadget_history_denied:0,history_retry_at:0});
  });
});
