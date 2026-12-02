const host = 'com.sirhap.muse_gadget';
const byId = (id) => document.getElementById(id);
const token = byId('sdk-token');
const actions = [...document.querySelectorAll('button[data-action], button[type=submit], #replace-pairing')];
let port;
let paired = false;
let exported = false;
let assistantReady = false;
let lastSavedAt;
let replacing = false;

const errors = {
  invalid_sdk_token_format: 'SDK Token 格式不正确。',
  sdk_token_required: '请先在 Muse 控制台取得 SDK Token，再输入到这个字段。',
  phone_disconnected: '手机断开了蓝牙。可返回「添加设备」，再开始配对一次。',
  pairing_timeout: '配对已超时，请重新开始。',
  device_verification_failed: 'Muse 未接受设备凭证，请检查手机和 Mac 的网络后重试。',
  muse_unreachable: 'Mac 无法访问 Muse，请检查网络或代理。',
  bluetooth_helper_closed: '蓝牙助手已关闭，请检查 macOS 蓝牙权限。',
  pairing_save_failed: '凭证保存失败，请检查本机凭证目录的权限。',
  export_failed: '无法生成 JSON，请检查配对状态和文件权限。',
  refresh_failed: '刷新失败，请检查设备凭证和网络。',
  connect_failed: '设备凭证已保存，但无法连接 Muse。请检查网络后重试。',
  load_verifier_failed: '验活依赖没有安装，请重新安装本机助手。',
  save_rotation_failed: 'Muse 已刷新令牌，但本机未能保存。请检查凭证目录权限。',
  already_running: '本机助手正在执行其他操作，请稍后再试。',
  pairing_replace_failed: '新配对未能启用，请检查本机凭证目录。',
  file_unavailable: '请先导出 JSON，再在 Finder 中查看。',
};

function render() {
  byId('pair-panel').hidden = !assistantReady || (paired && !replacing);
  byId('file-panel').hidden = !assistantReady || !paired || replacing;
  byId('setup-panel').hidden = assistantReady || Boolean(port);
  byId('cancel').hidden = !port && !replacing;
  for (const button of actions) button.disabled = Boolean(port) || (button.dataset.action === 'reveal' && !exported);
}

function feedback(text, error = false) {
  const output = byId('feedback');
  output.hidden = !text;
  output.textContent = text;
  output.dataset.tone = error ? 'error' : '';
}

function run(action, sdkToken) {
  if (port) return;
  let received = false;
  const connection = chrome.runtime.connectNative(host);
  port = connection;
  render();
  if (action !== 'status') feedback('正在处理…');
  connection.onMessage.addListener((message) => {
    if (message.event === 'progress') { feedback(message.text); return; }
    if (message.event !== 'result') return;
    received = true;
    assistantReady = true;
    if (message.paired !== undefined) paired = message.paired;
    if (message.exported !== undefined) exported = message.exported;
    if (message.file) exported = true;
    if (Number.isFinite(message.access_token_saved_at)) lastSavedAt = message.access_token_saved_at;
    const savedAt = lastSavedAt ? '，令牌保存于 ' + new Date(lastSavedAt * 1000).toLocaleString('zh-CN') : '';
    byId('status').textContent = paired ? '已配对' + savedAt : '等待配对';
    if (message.ok) {
      if (action === 'pair') {
        replacing = false;
        feedback('设备配对成功，已生成 gadget-credentials.json。');
      }
      if (action === 'verify') feedback('VM 查询、Noise 连接和订阅均通过。');
      if (action === 'refresh') feedback('令牌已刷新，已更新 gadget-credentials.json。');
      if (action === 'export') feedback('已导出 gadget-credentials.json。');
      if (action === 'status') feedback('');
      if (action === 'reveal') feedback('已在 Finder 中显示凭证文件。');
    } else {
      feedback(message.upstream_status === 401
        ? 'Muse 拒绝了设备令牌。可先刷新，再验证连接。'
        : errors[message.reason] || '操作未完成，请检查本机助手和网络后重试。', true);
    }
    render();
  });
  connection.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError;
    if (port !== connection) return;
    port = undefined;
    if (!received) {
      const missing = /not found|forbidden/i.test(error?.message || '');
      if (missing) assistantReady = false;
      byId('status').textContent = assistantReady ? '本机助手已断开' : '未连接本机助手';
      feedback(assistantReady ? '本机操作已中断，可重新尝试。' : '请先安装本机助手，然后重新检查。', true);
    }
    render();
  });
  connection.postMessage(action === 'pair' ? { action, sdk_token: sdkToken, replace: replacing } : { action });
}

byId('pair-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const value = token.value.trim();
  if (value && !/^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) {
    feedback(errors.invalid_sdk_token_format, true);
    return;
  }
  token.value = '';
  run('pair', value);
});
byId('cancel').addEventListener('click', () => {
  const connection = port;
  port = undefined;
  replacing = false;
  connection?.disconnect();
  feedback('已取消配对。');
  render();
});
byId('replace-pairing').addEventListener('click', () => {
  replacing = true;
  feedback('新设备验证成功后会替换当前导出文件，之前的配对会在本机备份。');
  render();
  token.focus();
});
for (const button of actions) {
  if (button.dataset.action) button.addEventListener('click', () => run(button.dataset.action));
}
run('status');
