import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/sample.svg', ['sample.svg', 'image/svg+xml']],
  ['/sample.mp4', ['sample.mp4', 'video/mp4']],
]);
const rooms = new Map();
const RETAIN = 150;

/** This in-memory transport is a local fixture, not a production authentication or storage layer. */
function roomFor(id) {
  if (!/^[a-z0-9-]{36}$/.test(id ?? '')) return null;
  if (!rooms.has(id)) {
    if (rooms.size >= 32) return null;
    rooms.set(id, { next: 1, journal: [], listeners: new Set() });
  }
  return rooms.get(id);
}
const frame = event => `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
function publish(room, kind, text, src) {
  const event = { seq: room.next++, at: Date.now(), kind, text, ...(src && { src }) };
  room.journal.push(event);
  if (room.journal.length > RETAIN) room.journal.shift();
  for (const response of room.listeners) {
    if (!response.write(frame(event))) response.destroy();
  }
}
function queueDemo(room, kickoff = 400) {
  for (const [delay, kind, label, src] of [
    [0, 'progress', '任务已开始，我会把进度和结果分开发。'],
    [1_200, 'text', '第一批结果已完成。你不用再发消息，我会继续更新。'],
    [2_600, 'image', '图片预览', '/sample.svg'],
    [4_000, 'video', '视频预览', '/sample.mp4'],
    [5_100, 'text', '全部完成。断线期间产生的消息也会在重连后补齐。'],
  ]) setTimeout(() => publish(room, kind, label, src), kickoff + delay).unref();
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const port = Number(process.env.PORT ?? 4193);
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [name, type] = assets.get(url.pathname);
      const bytes = await readFile(fileURLToPath(new URL(name, import.meta.url)));
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'" });
      res.end(bytes);
      return;
    }
    if (url.pathname !== '/events' && url.pathname !== '/send' && url.pathname !== '/sample') return json(res, 404, {});
    if ((url.pathname === '/events' && req.method !== 'GET') ||
      (url.pathname !== '/events' && req.method !== 'POST')) return json(res, 405, {});
    if (req.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(req.headers.origin)) {
      return json(res, 403, {});
    }
    const room = roomFor(url.searchParams.get('room'));
    if (!room) return json(res, 400, {});
    if (url.pathname === '/events') {
      const raw = req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0';
      const after = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(after)) return json(res, 400, {});
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform' });
      res.write('retry: 1000\n\n');
      const reset = after >= room.next || (after > 0 && after < (room.journal[0]?.seq ?? 1) - 1);
      if (reset) res.write('event: reset\ndata: {}\n\n');
      for (const event of room.journal) if (reset || event.seq > after) res.write(frame(event));
      room.listeners.add(res);
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 10_000);
      res.on('close', () => { clearInterval(heartbeat); room.listeners.delete(res); });
      return;
    }
    if (url.pathname === '/send') {
      req.setEncoding('utf8');
      let text = '';
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 500) return json(res, 413, {});
      }
      if (!text.trim()) return json(res, 400, {});
      publish(room, 'user', text.trim());
    }
    if (room.lastSample && Date.now() - room.lastSample < 6_000) {
      if (url.pathname === '/send') publish(room, 'text', '上一段演示还在发送，可以先等它完成。');
      return json(res, 202, {});
    }
    room.lastSample = Date.now();
    queueDemo(room);
    return json(res, 202, {});
  } catch {
    if (!res.headersSent) json(res, 500, {});
    else res.destroy();
  }
});

server.listen(port, '127.0.0.1', () => console.log(`Muse 网页聊天原型：http://127.0.0.1:${server.address().port}/`));
