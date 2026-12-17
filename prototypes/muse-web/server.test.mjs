import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function nextEvent(reader, state) {
  for (;;) {
    const boundary = state.buffer.indexOf('\n\n');
    if (boundary !== -1) {
      const frame = state.buffer.slice(0, boundary);
      state.buffer = state.buffer.slice(boundary + 2);
      const data = frame.split('\n').find(line => line.startsWith('data: '));
      if (data) return JSON.parse(data.slice(6));
      continue;
    }
    const chunk = await reader.read();
    assert.equal(chunk.done, false, 'stream ended before expected event');
    state.buffer += state.decoder.decode(chunk.value, { stream: true });
  }
}

test('server initiates later messages and replays only the missed sequence after reconnect', { timeout: 10_000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))],
    { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  const [startup] = await once(child.stdout, 'data');
  const origin = startup.toString().match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin);
  const room = randomUUID();
  const events = origin + '/events?' + new URLSearchParams({room});
  const freshState = () => ({ buffer: '', decoder: new TextDecoder() });
  const first = (await fetch(events)).body.getReader();
  assert.equal((await fetch(origin + '/sample?room=' + room, { method: 'POST' })).status, 202);
  const initial = await nextEvent(first, freshState());
  assert.equal(initial.seq, 1);
  assert.equal(initial.kind, 'progress');
  await first.cancel();

  const resumed = (await fetch(events + '&after=0', { headers: { 'Last-Event-ID': '1' } })).body.getReader();
  const state = freshState();
  const recovered = [];
  for (let i = 0; i < 4; i++) recovered.push(await nextEvent(resumed, state));
  assert.deepEqual(recovered.map(x => [x.seq, x.kind]), [[2, 'text'], [3, 'image'], [4, 'video'], [5, 'text']]);
  await resumed.cancel();
  assert.equal((await fetch(origin + recovered[1].src)).headers.get('Content-Type'), 'image/svg+xml');
  assert.equal((await fetch(origin + recovered[2].src)).headers.get('Content-Type'), 'video/mp4');
});
