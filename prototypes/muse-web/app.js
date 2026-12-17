const select = id => document.getElementById(id);
const timeline = select('timeline');
const status = select('status');
const journal = select('messages');
let room = sessionStorage.getItem('muse-prototype-room');
if (!room) {
  room = crypto.randomUUID();
  sessionStorage.setItem('muse-prototype-room', room);
}
let cursor = 0;
let stream;
let disconnected = false;
const allowedMedia = { image: '/sample.svg', video: '/sample.mp4' };

function show(event) {
  if (!Number.isSafeInteger(event.seq) || event.seq <= cursor || !['user', 'progress', 'text', 'image', 'video'].includes(event.kind)) return;
  cursor = event.seq;
  const nearBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 90;
  select('intro').hidden = true;
  const li = document.createElement('li');
  li.className = 'message ' + event.kind;
  li.dataset.seq = String(event.seq);
  const body = document.createElement('div');
  body.className = 'bubble';
  body.textContent = event.text;
  if (allowedMedia[event.kind] && event.src === allowedMedia[event.kind]) {
    const media = document.createElement(event.kind === 'image' ? 'img' : 'video');
    media.src = event.src;
    if (event.kind === 'image') media.alt = '模拟花园图片';
    else {
      media.controls = true;
      media.playsInline = true;
      media.preload = 'metadata';
      media.setAttribute('aria-label', '模拟视频');
    }
    body.append(media);
  }
  const time = document.createElement('time');
  time.className = 'time';
  time.dateTime = new Date(event.at).toISOString();
  time.textContent = new Date(event.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  li.append(body, time);
  journal.append(li);
  if (nearBottom || event.kind === 'user') timeline.scrollTop = timeline.scrollHeight;
}

function connect() {
  status.textContent = cursor ? '重连中' : '连接中';
  stream = new EventSource('/events?' + new URLSearchParams({ room, after: String(cursor) }));
  stream.addEventListener('open', () => { status.textContent = '在线 · 实时接收'; });
  stream.addEventListener('error', () => { status.textContent = '连接中断，正在重试…'; });
  stream.addEventListener('message', message => show(JSON.parse(message.data)));
  stream.addEventListener('reset', () => {
    cursor = 0;
    journal.replaceChildren();
    select('intro').hidden = false;
  });
}

select('connection').addEventListener('click', event => {
  disconnected = !disconnected;
  if (disconnected) {
    stream.close();
    status.textContent = '已断线 · 待重连补收';
  } else connect();
  event.currentTarget.textContent = disconnected ? '重新连接' : '模拟断线';
});

async function post(endpoint, text) {
  const response = await fetch(endpoint + '?' + new URLSearchParams({ room }), { method: 'POST', body: text });
  if (!response.ok) throw new Error('请求失败');
  select('notice').textContent = '仅使用模拟数据，未连接真实 Muse。';
}

function reportFailure() { select('notice').textContent = '请求未完成，请检查本地预览是否仍在运行。'; }
select('sample').addEventListener('click', () => { void post('/sample').catch(reportFailure); });
select('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const field = select('draft');
  const value = field.value.trim();
  if (!value) return;
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  try { await post('/send', value); if (field.value.trim() === value) field.value = ''; }
  catch { reportFailure(); }
  finally { button.disabled = false; }
});
connect();
