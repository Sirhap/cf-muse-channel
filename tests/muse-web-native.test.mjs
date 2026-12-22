import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';

const fakeKey = '9'.repeat(64);
const fixture = String.raw`
import { MuseWebNative, MuseWebNativeState as Live } from './src/muse-web-native';
export { MuseWebNative };
export class State extends Live {
  async alarm() {}
  async fixture(request) {
    const sql = this.ctx.storage.sql;
    const mode = new URL(request.url).pathname;
    if (mode === '/cooldown-elapsed') sql.exec("UPDATE bridge_meta SET value=0 WHERE key='manual_after'");
    if (mode === '/tick') await super.alarm();
    if (mode === '/expire') sql.exec("UPDATE bridge_meta SET value=? WHERE key='active_until'", Date.now() - 1);
    if (mode === '/behind') {
      const rows = await this.ctx.storage.get('rows');
      rows.push({seq:5,event_name:'message.assistant',message_id:'reply-behind',
        payload:{role:'assistant',status:'completed',content:'recovered',reply_to_message_id:'user-1'}});
      rows.push({seq:6,event_name:'message.assistant',message_id:'foreign',
        payload:{role:'assistant',status:'completed',content:'never publish',reply_to_message_id:'other-input'}});
      await this.ctx.storage.put('rows',rows);
      rows.push({seq:7,event_name:'message.assistant',message_id:'standalone',
        payload:{role:'assistant',status:'completed',display_text:'direct'}});
      rows.push({seq:8,event_name:'message.user',message_id:'foreign-user',payload:{}});
      rows.push({seq:9,event_name:'message.assistant',message_id:'not-ours',
        payload:{role:'assistant',status:'completed',display_text:'blocked'}});
      await this.ctx.storage.put('rows',rows);
      sql.exec("UPDATE bridge_binding SET cursor=9");
      sql.exec("DELETE FROM bridge_meta WHERE key='reviewed_direct_v3'");
    }
    if (mode === '/late') {
      const rows = await this.ctx.storage.get('rows');
      rows.push({seq:4,event_name:'message.assistant',message_id:'reply-late',
        payload:{ role:'assistant', status:'complete', display_text:'延迟的回复', reply_to_message_id:'reply-1' }});
      await this.ctx.storage.put('rows',rows);
    }
    return Response.json({connects:await this.ctx.storage.get('connects')??0, sends:await this.ctx.storage.get('sends')??0});
  }
  async connectUpstream(account, vm) {
    if (account !== 'explicit-test' || (vm && vm !== 'qa-vm')) throw Error('scope mismatch');
    const store = this.ctx.storage;
    await store.put('connects',(await store.get('connects')??0)+1);
    return {vm:'qa-vm',rpc:{
      close(){},
      async call(path) {
        const url = new URL(path,'https://upstream-fixture');
        if (url.pathname === '/session/start') {
          if (await store.get('rows')) throw Error('must not create twice');
          await store.put('rows',[{seq:1,event_name:'message.assistant',message_id:'baseline',payload:{status:'complete',display_text:'Excluded'}}]);
          return {session_id:'qa-session'};
        }
        if (url.pathname !== '/chat/history' || url.searchParams.get('session_id') !== 'qa-session') throw Error('scope mismatch');
        const rows = await store.get('rows');
        const after = url.searchParams.get('after_seq');
        const filtered = after === null ? rows.slice(-1) : rows.filter(row=>row.seq>Number(after));
        const limit = Number(url.searchParams.get('limit'));
        return {chat_events:filtered.slice(0,limit),has_more:filtered.length>limit};
      },
      async open(path,_v,_method,body) {
        if (path !== '/chat/stream' || body.session_id !== 'qa-session') throw Error('scope mismatch');
        const sends = (await store.get('sends')??0)+1;
        await store.put('sends',sends);
        if (body.items[0].text === 'failure') throw Error('uncertain after dispatch');
        const rows = await store.get('rows');
        rows.push({seq:2,event_name:'message.user',message_id:'user-1',payload:{metadata:{client_device_id:body.node_id}}});
        rows.push({seq:3,event_name:'message.assistant',message_id:'reply-1',payload:{
          role:'assistant',status:'complete',display_text:'x'.repeat(5000),reply_to_message_id:'user-1'}});
        await store.put('rows',rows);
        return 1;
      },
    }};
  }
}
export default {fetch(request, env) {
  if (new URL(request.url).hostname !== 'fixture.test') return new Response(null,{status:404});
  return env.MUSE_WEB_NATIVE.getByName('standalone-web-direct-v2').fixture(request);
}};
`;
const consumer = String.raw`
export default {
  fetch(req, env) {
    const url = new URL(req.url);
    return env.NATIVE.fetch(new Request('https://internal'+url.pathname+url.search,req));
  }
};
`;

test('private named binding delivers scoped distinct replies without replay', async () => {
  const bundle = await build({stdin:{contents:fixture,resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'esm',external:['cloudflare:workers','node:*']});
  const cf = {name:'producer',modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2025-05-01',
    bindings:{MUSE_WEB_NATIVE_ENABLED:'true',MUSE_WEB_NATIVE_ACCOUNT:'explicit-test',MUSE_WEB_NATIVE_KEY:fakeKey},
    durableObjects:{MUSE_WEB_NATIVE:{className:'State',useSQLite:true}}};
  const mf = new Miniflare({workers:[cf,{name:'consumer',script:consumer,modules:true,
    serviceBindings:{NATIVE:{name:'producer',entrypoint:'MuseWebNative'}}}]});
  try {
    const client=await mf.getWorker('consumer');
    const internal=await mf.getWorker('producer');
    const headers={'Authorization':'Bearer '+fakeKey,'Content-Type':'application/json'};
    const fixture = async path => (await internal.fetch('https://fixture.test'+path)).json();
    const submit = (id,text)=>client.fetch('https://web.invalid/message',{method:'POST',headers,body:JSON.stringify({id,text})});
    const read = async query => {
      const response=await client.fetch('https://web.invalid/events?'+query,{headers});
      assert.equal(response.status,200);
      return response.json();
    };
    assert.equal((await internal.fetch('https://public.test/events',{headers})).status,404);
    assert.equal((await client.fetch('https://web.invalid/events')).status,401);
    assert.equal((await client.fetch('https://web.invalid/events',{headers:{Authorization:'Bearer '+'8'.repeat(64)}})).status,401);
    assert.deepEqual(await read('after=0&refresh=1'),{items:[],next:0});
    assert.equal((await fixture('/tick')).connects,0);
    assert.deepEqual(await (await submit('first','question')).json(),{id:'first',state:'accepted'});
    assert.deepEqual((await read('after=9007199254740991')).health, {
      intent: 'accepted', bound: false, baseline: false, cursor: false, step: 0, pending: false,
    });
    assert.equal((await submit('first','question')).status,202);
    assert.equal((await submit('first','different')).status,409);
    assert.deepEqual(await fixture('/tick'),{connects:1,sends:1});
    const first=await read('after=0');
    assert.equal(first.items.length,1);
    assert.equal(first.items[0].id,'reply-1');
    assert.ok(first.items[0].text.length<=4096);
    assert.match(first.items[0].text,/截断/);
    await fixture('/expire');
    await fixture('/late');
    assert.deepEqual(await read('after='+first.next),{items:[],next:first.next});
    assert.deepEqual(await fixture('/tick'),{connects:1,sends:1});
    await read('after='+first.next+'&refresh=1');
    assert.deepEqual(await fixture('/tick'),{connects:2,sends:1});
    const late=await read('after='+first.next);
    assert.deepEqual(late.items.map(({id,text})=>({id,text})),[{id:'reply-late',text:'延迟的回复'}]);
    await read('after='+late.next+'&refresh=1');
    assert.deepEqual(await fixture('/tick'),{connects:2,sends:1});
    await submit('uncertain','failure');
    assert.deepEqual(await fixture('/tick'),{connects:3,sends:2});
    assert.deepEqual(await (await submit('uncertain','failure')).json(),{id:'uncertain',state:'unknown'});
    assert.deepEqual(await fixture('/tick'),{connects:4,sends:2});
    const warning=await read('after='+late.next);
    assert.equal(warning.items.length,1);
    assert.match(warning.items[0].text,/不.*自动重发/);
    await fixture('/behind');
    assert.deepEqual(await fixture('/tick'),{connects:5,sends:2});
    const recovered=await read('after='+warning.next);
    assert.deepEqual(recovered.items.map(x=>x.text),['recovered','direct']);
    assert.deepEqual(await fixture('/tick'),{connects:6,sends:2});
    assert.deepEqual((await read('after='+recovered.next)).items,[]);
    await fixture('/expire');
    await fixture('/tick');
    for (let i=1; i<=6; i++) {
      await fixture('/cooldown-elapsed');
      await read('after=0&refresh=1');
      assert.deepEqual(await fixture('/tick'), {connects:6+i,sends:2});
    }
    for (let i=1; i<=12; i++) assert.equal((await submit('batch-'+i,'text-'+i)).status,202);
    assert.equal((await submit('batch-13','full')).status,429);
    assert.equal((await submit('batch-6','text-6')).status,202);
  } finally {
    await mf.dispose();
  }
});
