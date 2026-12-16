import { openChatPanel, openChatPanelScript } from "./openchat-panel";
import { mobileManaged } from "./mobile";
import { botAdminStyles } from "./bot-admin-styles";
import { ADMIN_EDITOR_HEADER, botSlotChannel, MANAGED_BOTS_PATH } from "./bots";
import { consoleDocument, consoleHeader, icon, relayLines } from "../admin-page";
import { weixinPairingPanel, weixinPairingStyle, weixinPairingScript } from "./weixin-pairing-ui";

/** Both signed-in entry points share navigation. Bot editors keep their scoped API. */
export function managedPage(local = false, bot?: { slot: string }, entry: "channels" | "accounts" = "channels", openChatEnabled = false) {
  const scope = bot ? botSlotChannel(bot.slot) : null;
  const apiBase = scope ? MANAGED_BOTS_PATH + "/" + bot!.slot : "/admin/managed";
  return consoleDocument(local, true, {
    bot: !!bot,
    styles: weixinPairingStyle + botAdminStyles,
    markup: `<div class="shell" id="managed-shell">
  ${consoleHeader(local, true, "managed")}
  <main class="main">
    <header class="heading">
      <h1>${scope ? (scope === "weixin" ? "微信机器人" : "企业微信机器人") : "CF 渠道托管"}</h1>
      <p>${scope ? "此机器人拥有独立的凭证、白名单和会话。自动 Outbox 和跨渠道兜底仍由默认渠道处理。"
        : "微信 / 企业微信双向文字与 6MB 媒体原生托管、Outbox 定时推送与网关诊断"}</p>
    </header>

    <section class="metrics ${scope ? "metrics-2" : "metrics-4"}" aria-label="托管渠道核心指标">
      ${relayLines}
      <article class="panel metric ${scope === "wecom" ? "bot-scope-hidden" : ""}">
        <div class="metric-label">微信网关</div>
        <div class="metric-value"><span id="wx-metric-state">查询中</span></div>
        <div class="metric-note" id="wx-metric-note">等待读取状态</div>
      </article>
      <article class="panel metric ${scope === "weixin" ? "bot-scope-hidden" : ""}">
        <div class="metric-label">企业微信网关</div>
        <div class="metric-value"><span id="wc-metric-state">查询中</span></div>
        <div class="metric-note" id="wc-metric-note">等待读取状态</div>
      </article>
      <article class="panel metric">
        <div class="metric-label">原生会话 / 队列</div>
        <div class="metric-value metric-time" id="session-metric">—</div>
        <div class="metric-note" id="queue-metric-note">等待读取队列</div>
      </article>
      <article class="panel metric ${scope ? "bot-scope-hidden" : ""}">
        <div class="metric-label">Outbox 增量偏移</div>
        <div class="metric-value metric-time" id="outbox-metric">—</div>
        <div class="metric-note" id="runtime-metric-note">text+media</div>
      </article>
    </section>

    ${scope ? '<p><a class="secondary btn-sm link-btn" href="/admin/managed">← 返回所有渠道</a></p>' : `
      <section class="panel overview bot-directory" aria-labelledby="bots-title">
        <div class="panel-heading">
          <div>
            <h2 id="bots-title">机器人账号</h2>
            <p class="bot-directory__intro">每个账号单独管理凭证和白名单，新增不会覆盖默认渠道。</p>
          </div>
        </div>
        <div class="bot-platforms">
          ${(["weixin","wecom"] as const).map((kind) => `<article class="bot-platform bot-platform--${kind}">
            <div class="bot-platform__header">
              <h3 class="bot-platform__heading"><span class="bot-platform__glyph">${icon(kind === "weixin" ? "wechat" : "wecom")}</span>${kind === "weixin" ? "微信" : "企业微信"}</h3>
              <button class="bot-platform__add" type="button" data-add-bot="${kind}">${kind === "weixin" ? "＋ 添加微信授权" : "＋ 添加企微机器人"}</button>
            </div>
            <ul class="bot-platform__list" id="bot-list-${kind}">
              <li><a class="bot-platform__row" href="#title-${kind}"><span class="bot-platform__name" id="default-bot-${kind}">默认机器人</span><span class="bot-platform__route"><span class="bot-platform__type">默认</span><span aria-hidden="true">↘</span></span></a></li>
            </ul>
          </article>`).join("")}
        </div>
        <p id="bot-directory-status" class="bot-platform__empty" role="status"></p>
      </section>`}
    ${scope ? "" : openChatPanel(openChatEnabled)}
    <section class="panel overview section-block" aria-labelledby="ops-title">
      <div class="panel-heading">
        <div>
          <h2 id="ops-title">运行调度与网关诊断</h2>
          <p class="muted" id="alarm-summary">正在读取调度器与连接状态…</p>
        </div>
        <div class="actions">
          <button id="refresh" class="secondary" type="button">${icon("refresh")}刷新状态</button>
          <button id="wake-btn" class="secondary" type="button">立即同步会话 &amp; Outbox</button>
          <button id="conn-btn" class="secondary" type="button">网关连通性探测</button>
        </div>
      </div>
      <div class="chip-row" id="summary-chips"></div>
      <output id="ops-feedback" class="status-banner" role="status" hidden></output>
    </section>

    <div class="grid-2 ${scope ? "single-editor" : ""}">
      ${(["weixin", "wecom"] as const).map((channel) => `<section class="panel editor ${scope && scope !== channel ? "bot-scope-hidden" : ""}" aria-labelledby="title-${channel}">
        <div class="panel-heading">
          <h2 id="title-${channel}">${channel === "weixin" ? icon("wechat") + " 微信渠道" : icon("wecom") + " 企业微信渠道"}</h2>
          <div class="account-actions">
            <span class="tag" id="badge-${channel}">查询中</span>
            <button class="secondary btn-sm" type="button" data-toggle="${channel}" id="toggle-${channel}" hidden>暂停</button>
          </div>
        </div>
        <p class="muted" id="meta-${channel}">正在读取渠道状态…</p>
        ${channel === "weixin" ? weixinPairingPanel : ""}
        <details class="config-details managed-reveal" id="details-${channel}">
          <summary id="summary-${channel}">展开修改凭证与发送者白名单</summary>
          <form data-channel="${channel}" autocomplete="off">
            <label>${channel === "weixin" ? "机器人账号（可选，默认 weixin-bot）" : "机器人账号"}<input name="account" ${channel === "weixin" ? "" : "required"} maxlength="512" placeholder="${channel === "weixin" ? "留空默认 weixin-bot（或填 ilink_bot_id）" : "企业微信 aibot_id"}"></label>
            <label>${channel === "weixin" ? "iLink Bot Token" : "机器人 Secret"}
              <div class="secret-field">
                <input name="secret" type="password" required maxlength="16384" autocomplete="new-password" placeholder="首次配置需填写；已配置时默认加密展示">
                <button class="secret-eye-btn" type="button" data-secret-eye="${channel}" aria-controls="stored-secret-${channel}" aria-label="显示或隐藏密钥" aria-pressed="false" title="显示密钥">
                  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
                </button>
              </div>
            </label>
            <code class="stored-secret-preview" id="stored-secret-${channel}" hidden></code>
            <label>允许的发送者 ID<textarea name="senders" required placeholder="每行一个发送者 ID（保存后默认回显）"></textarea><span class="muted">开启自动审批后，名单内所有成员的私聊任务可自动访问未列入域名白名单的 HTTPS 站点。群聊不享受此权限。</span></label>
            <label>手动审批人员 ID<textarea name="approvers" placeholder="填写上方名单中的发送者 ID，每行一个"></textarea><span class="muted">这些人员可在私聊中发送 /approvals 和 /approve。</span></label>
            ${channel === "weixin" && !scope ? '<label>企微兜底的收件人绑定（可选）<textarea name="fallbacks" placeholder="每行：微信 ID  企业微信机器人 ID  企业微信收件人 ID"></textarea><span class="muted">只给同一位接收人建立绑定；留空不跨渠道转发。</span></label>' : ""}
            <label class="toggle"><input name="enabled" type="checkbox" checked>保存后立即启用此渠道</label>
            <div class="actions">
              <button class="primary" type="submit">保存配置</button>
            </div>
            <output role="status" class="status-banner" hidden></output>
          </form>
        </details>
      </section>`).join("")}
    </div>

    <section class="panel editor section-block" aria-labelledby="push-title">
      <div class="panel-heading">
        <h2 id="push-title">主动消息推送 / 渠道测试台</h2>
        <p>${scope ? "向此机器人的白名单会话发送测试消息，不会转到其他机器人。" : "向已认证的白名单会话主动推送通知或测试沙盒媒体回发（未指定收件人时优先最近活跃渠道）。"}</p>
      </div>
      <form id="push-form" autocomplete="off">
        <div class="inline-fields">
          <label>推送渠道策略
            <select name="channel">
              <option value="auto">自动选择最近活跃渠道</option>
              <option value="weixin">仅微信（需已有近期对话 context_token）</option>
              <option value="wecom">仅企业微信（支持随时主动推送）</option>
            </select>
          </label>
          <label>指定目标会话 ID（可选）
            <input name="chat" maxlength="512" placeholder="留空自动选择；同一 ID 在两个渠道存在时需指定渠道">
          </label>
        </div>
        <label>消息内容（发送附件请指定目标会话 ID，独占一行输入 <code>[[FILE:workspace/...]]</code>。文件来自该会话当前绑定的虚机）
          <textarea name="text" required maxlength="16000" placeholder="输入要主动发送到手机微信/企业微信的消息正文…"></textarea>
        </label>
        <div class="actions">
          <button class="primary" type="submit">立即发送推送</button>
          <button class="secondary" id="push-clear" type="button">清空内容</button>
        </div>
        <output id="push-feedback" class="status-banner" role="status" hidden></output>
      </form>
    </section>

    <div class="grid-2">
      <section class="panel overview" aria-labelledby="recent-tasks-title">
        <div class="panel-heading">
          <h2 id="recent-tasks-title">最近入站任务（Top 10）</h2>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>#ID</th><th>渠道</th><th>状态</th><th>消息 ID</th><th>时间</th></tr></thead>
            <tbody id="recent-tasks-body"><tr><td colspan="5" class="muted">加载中…</td></tr></tbody>
          </table>
        </div>
      </section>

      <section class="panel overview" aria-labelledby="recent-deliveries-title">
        <div class="panel-heading">
          <h2 id="recent-deliveries-title">最近回复投递（Top 10）</h2>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>#投递</th><th>关联任务</th><th>状态</th><th>详情 / 操作</th></tr></thead>
            <tbody id="recent-deliveries-body"><tr><td colspan="4" class="muted">加载中…</td></tr></tbody>
          </table>
        </div>
      </section>
    </div>

    <footer class="footer"><span>${icon("lock")}渠道密钥默认遮盖，仅在管理员主动查看时只读显示</span><span>所有时间均为北京时间</span></footer>
  </main>
</div>`,
    script: `
const byId = (id) => document.getElementById(id);
const labels = { weixin: "微信", wecom: "企业微信" };
const phases = {
  queued: "待转发", submitting: "发送中", submitted: "已交给 Muse", running: "处理中",
  succeeded: "已处理", unknown: "待核对", cancelled: "已停止", failed: "未完成",
  delivered: "已确认投递", pending: "待投递", sending: "投递中"
};
const fmtTime = (ms) => typeof ms === "number" && Number.isFinite(ms)
  ? new Date(ms).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—";
const fmtShortTime = (ms) => typeof ms === "number" && Number.isFinite(ms)
  ? new Date(ms).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "—";
const fmtBytes = (b) => typeof b === "number" && b > 0
  ? (b >= 1048576 ? (b / 1048576).toFixed(2) + " MiB" : (b / 1024).toFixed(1) + " KiB") : "0 B";

const apiBase = ${JSON.stringify(apiBase)};
const botScope = ${JSON.stringify(scope)};
const saveErrors = {
  duplicate_bot: "这个机器人已经配置，请返回账号列表编辑它。",
  bot_identity_immutable: "不能在当前配置里换成另一个机器人。请返回账号列表，使用「添加」创建独立配置。",
  bot_limit_reached: "已达到此渠道的机器人上限（20 个附加机器人）。",
  fallback_requires_default_channels: "跨渠道兜底只适用于默认渠道。",
  channel_configuration_changed: "配置已被其他操作更新，请刷新后重试。",
};
const apiPath = (action) => apiBase + "/" + action;

let latestStatus = null;
let mobileChannelStatus = null;
const dirtyForms = { weixin: false, wecom: false };
const formRevision = { weixin: 0, wecom: 0 };
let refreshRevision = 0;
const secretMaskTimers = { weixin: null, wecom: null };
const MASKED_SENTINEL = "••••••••••••••••";
const EYE_OPEN_SVG = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_CLOSED_SVG = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';

function showBanner(el, text, tone = "") {
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
  el.hidden = !text;
}

function setSecretMaskUI(ch, visible, savedSecret = "") {
  const form = document.querySelector('form[data-channel="' + ch + '"]');
  const eyeBtn = document.querySelector('[data-secret-eye="' + ch + '"]');
  const secretInput = form?.elements.secret;
  if (!secretInput || !eyeBtn) return;
  const preview = byId("stored-secret-" + ch);
  if (preview) {
    preview.textContent = visible ? savedSecret : "";
    preview.hidden = !visible || !savedSecret;
  }
  // Displaying the stored value is independent of the editable form and POST payload.
  secretInput.type = visible && !savedSecret ? "text" : "password";
  eyeBtn.innerHTML = visible ? EYE_CLOSED_SVG : EYE_OPEN_SVG;
  eyeBtn.setAttribute("aria-pressed", visible ? "true" : "false");
  eyeBtn.title = visible ? "隐藏密钥" : "显示密钥";
}

function applyChannelFormDefaults(ch, cfg, configured) {
  const form = document.querySelector('form[data-channel="' + ch + '"]');
  if (!form) return;
  const secretInput = form.elements.secret;
  if (secretInput) {
    secretInput.required = !configured;
    secretInput.placeholder = configured
      ? "已保存密钥（点右侧小眼查看，或直接改写）"
      : "首次配置需填入密钥";
    if (configured && !dirtyForms[ch] && secretInput.type === "password") {
      secretInput.value = MASKED_SENTINEL;
      secretInput.dataset.masked = "true";
    }
  }
  if (!cfg || dirtyForms[ch]) return;
  if (typeof cfg.account === "string") form.elements.account.value = cfg.account;
  if (Array.isArray(cfg.allowedSenders)) form.elements.senders.value = cfg.allowedSenders.join("\\n");
  form.elements.approvers.value = Array.isArray(cfg.approvalSenders) ? cfg.approvalSenders.join("\\n") : "";
  if (form.elements.fallbacks) form.elements.fallbacks.value = Array.isArray(cfg.wecomFallbacks)
    ? cfg.wecomFallbacks.map((rule) => [rule.weixinChat, rule.wecomAccount, rule.wecomChat].join(" ")).join("\\n") : "";
  if (typeof cfg.enabled === "boolean") form.elements.enabled.checked = cfg.enabled;
}

function renderChannelDefaults(data) {
  for (const ch of ["weixin", "wecom"]) {
    const cfg = data[ch];
    applyChannelFormDefaults(ch, cfg, Boolean(cfg?.configured));
    const defaultBot = byId("default-bot-" + ch);
    if (defaultBot) defaultBot.textContent = cfg?.account || "默认机器人（未配置）";
    if (cfg?.account) {
      const metaEl = byId("meta-" + ch);
      const curText = metaEl?.textContent || "";
      if (metaEl && !curText.includes("账号：")) {
        metaEl.textContent = "账号：" + cfg.account + " · " + curText;
      }
    }
  }
}

async function loadChannelDefaults(force = false) {
  if (!force && dirtyForms.weixin && dirtyForms.wecom) return;
  try {
    const r = await fetch(apiPath("reveal"), {
      method: "POST", cache: "no-store", credentials: "same-origin"
    });
    if (r.status === 401 || !r.ok) return;
    const data = await r.json();
    renderChannelDefaults(data);
  } catch { /* ignore reveal failure */ }
}

const openedChannelConfigs = new Set();

function renderStatus(d) {
  latestStatus = d;
  for (const ch of ["weixin", "wecom"]) {
    const info = d.channels?.[ch] ?? {};
    const prefix = ch === "weixin" ? "wx" : "wc";
    const stateText = !info.configured ? "未配置" : !info.enabled ? "已暂停" : info.connected ? "连接正常" : info.error ? "连接异常" : "等待连接";
    const tone = !info.configured || !info.enabled ? "" : info.connected ? "good" : info.error ? "warning" : "";
    const metricEl = byId(prefix + "-metric-state");
    metricEl.textContent = stateText;
    metricEl.dataset.tone = tone;
    byId(prefix + "-metric-note").textContent = info.configured
      ? ("白名单 " + (info.sender_count ?? 0) + " 人" + (info.last_ok ? " · " + fmtShortTime(info.last_ok) : ""))
      : "尚未保存渠道凭证";

    const badge = byId("badge-" + ch);
    badge.textContent = stateText;
    badge.dataset.tone = tone;
    byId("meta-" + ch).textContent = !info.configured
      ? "当前尚未配置该渠道，请在下方展开填写机器人凭证与允许的发送者 ID。"
      : ("已配置（白名单 " + (info.sender_count ?? 0) + " 人）"
        + (info.last_ok ? " · 最近通信 " + fmtTime(info.last_ok) : "")
        + (info.error ? " · 错误：" + info.error : ""));

    const details = byId("details-" + ch);
    if (!openedChannelConfigs.has(ch) && typeof info.configured === "boolean") {
      details.open = true;
      openedChannelConfigs.add(ch);
    }

    if (ch === "weixin") byId("wx-qr-start").textContent = info.configured ? "重新授权" : "添加授权";
    const toggleBtn = byId("toggle-" + ch);
    if (info.configured) {
      toggleBtn.hidden = false;
      toggleBtn.textContent = info.enabled ? "暂停渠道" : "启用渠道";
      toggleBtn.dataset.nextEnabled = info.enabled ? "false" : "true";
    } else {
      toggleBtn.hidden = true;
    }
  }

  const ns = d.native_sessions ?? {};
  const activeCount = ns.active ?? 0;
  const totalCount = ns.count ?? 0;
  byId("session-metric").textContent = activeCount + " / " + totalCount;
  const pendingLen = Array.isArray(d.pending) ? d.pending.length : 0;
  const turns = d.native_turns ?? {};
  byId("queue-metric-note").textContent = (d.native_turns ? "Muse 正在处理 " : "等待回复会话 ") + activeCount
    + " · 排队 " + pendingLen
    + (turns.waiting_input_receipt ? " · 等收件确认 " + turns.waiting_input_receipt : "")
    + (turns.unverified ? " · 近24h待核实 " + turns.unverified : "")
    + (ns.gadget_history_denied ? " · Gadget 无历史读取权限 " + ns.gadget_history_denied : "")
    + (ns.history_recovery ? " · 历史补查 " + ns.history_recovery : "")
    + (ns.unavailable ? " · 会话不可访问 " + ns.unavailable : "");

  const wxOff = d.outbox_offsets?.weixin ?? 0;
  const wcOff = d.outbox_offsets?.wecom ?? 0;
  byId("outbox-metric").textContent = fmtBytes(wxOff + wcOff);
  byId("runtime-metric-note").textContent = "微信 " + fmtBytes(wxOff) + " · 企微 " + fmtBytes(wcOff);

  const alarmParts = [
    "版本 " + (d.runtime_version ?? "native"),
    "能力 " + (d.scope ?? "text"),
    "最近调度 " + fmtTime(d.last_alarm_at),
    "下次唤醒 " + fmtShortTime(d.next_alarm_at)
  ];
  if (d.last_pump_error) alarmParts.push("⚠️ 最近泵错误: " + d.last_pump_error);
  byId("alarm-summary").textContent = alarmParts.join(" · ");

  const chipsEl = byId("summary-chips");
  chipsEl.innerHTML = "";
  const addChip = (text) => {
    const s = document.createElement("span");
    s.className = "chip";
    s.textContent = text;
    chipsEl.appendChild(s);
  };
  for (const row of (d.tasks ?? [])) addChip("任务·" + (phases[row.state] ?? row.state) + ": " + row.count);
  for (const row of (d.outbound ?? [])) addChip("投递·" + (phases[row.state] ?? row.state) + ": " + row.count);
  if (d.connectivity?.checked_at) {
    const wxOk = d.connectivity.weixin?.ok ? "正常" : (d.connectivity.weixin?.configured === false ? "未配" : "异常");
    const wcOk = d.connectivity.wecom?.ok ? "101握手正常" : "异常";
    addChip("最近探测 (" + fmtShortTime(d.connectivity.checked_at) + "): 微信 " + wxOk + " / 企微 " + wcOk);
  }

  const taskMap = new Map();
  const tasksBody = byId("recent-tasks-body");
  tasksBody.innerHTML = "";
  const recents = Array.isArray(d.recent) ? d.recent : [];
  if (!recents.length) {
    tasksBody.innerHTML = '<tr><td colspan="5" class="muted">暂无入站任务记录</td></tr>';
  } else {
    for (const t of recents) {
      taskMap.set(t.id, t);
      const tr = document.createElement("tr");
      const tone = t.state === "succeeded" || t.state === "submitted" ? "good" : (t.state === "failed" || t.state === "unknown" || t.error ? "warning" : "");
      tr.innerHTML = '<td class="mono">#' + t.id + '</td>'
        + '<td>' + (labels[t.channel] ?? t.channel ?? "—") + '</td>'
        + '<td><span class="tag" data-tone="' + tone + '">' + (phases[t.state] ?? t.state) + '</span></td>'
        + '<td class="mono"></td>'
        + '<td>' + fmtShortTime(t.created_at) + '</td>';
      const msgCell = tr.children[3];
      msgCell.textContent = (t.message_id ?? "—") + (t.error ? " (" + t.error + ")" : "");
      tasksBody.appendChild(tr);
    }
  }

  const delivBody = byId("recent-deliveries-body");
  delivBody.innerHTML = "";
  const deliveries = Array.isArray(d.deliveries) ? d.deliveries : [];
  if (!deliveries.length) {
    delivBody.innerHTML = '<tr><td colspan="4" class="muted">暂无回复投递记录</td></tr>';
  } else {
    for (const row of deliveries) {
      const tr = document.createElement("tr");
      const tone = row.state === "delivered" ? "good" : (row.state === "unknown" || row.error ? "warning" : "");
      tr.innerHTML = '<td class="mono">#' + row.id + '</td>'
        + '<td class="mono">#' + row.task_id + '</td>'
        + '<td><span class="tag" data-tone="' + tone + '">' + (phases[row.state] ?? row.state) + '</span></td>'
        + '<td></td>';
      const actionCell = tr.children[3];
      if (row.error) {
        const errSpan = document.createElement("span");
        errSpan.className = "mono";
        errSpan.textContent = String(row.error) + " ";
        actionCell.appendChild(errSpan);
      }
      const linkedTask = taskMap.get(row.task_id);
      if (row.state === "unknown" && row.confirmable && linkedTask?.message_id) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "secondary btn-sm";
        btn.textContent = "确认已收到";
        btn.addEventListener("click", () => void confirmDelivery(row.task_id, linkedTask.message_id, btn));
        actionCell.appendChild(btn);
      } else if (!row.error) {
        actionCell.textContent = row.state === "delivered" ? "已投递" : "处理中";
      }
      delivBody.appendChild(tr);
    }
  }
}

async function refresh(forceDefaults = false) {
  const revision = ++refreshRevision;
  try {
    const r = await fetch(apiPath("status"), { cache: "no-store", credentials: "same-origin",
      headers: { [${JSON.stringify(ADMIN_EDITOR_HEADER)}]: "1" } });
    if (r.status === 401) { location.assign("/admin/login"); return; }
    if (!r.ok) { showBanner(byId("ops-feedback"), "状态读取失败（HTTP " + r.status + "）", "warning"); return; }
    const statusData = await r.json();
    if (revision !== refreshRevision) return;
    renderStatus(statusData);
    mobileChannelStatus?.();
    if (statusData.editor_configs) renderChannelDefaults(statusData.editor_configs);
    // Old active objects can continue responding during an ordinary rollout.
    else if (forceDefaults) await loadChannelDefaults(true);
    else void loadChannelDefaults(false);
  } catch {
    showBanner(byId("ops-feedback"), "状态读取失败，请稍后重试。", "warning");
  }
}

async function confirmDelivery(taskId, messageId, btn) {
  btn.disabled = true;
  try {
    const r = await fetch(apiPath("confirm-delivery"), {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task_id: taskId, message_id: messageId, received: true })
    });
    if (r.status === 401) { location.assign("/admin/login"); return; }
    if (r.ok) {
      showBanner(byId("ops-feedback"), "已确认任务 #" + taskId + " 的回复送达。", "good");
      await refresh();
    } else {
      showBanner(byId("ops-feedback"), "只能确认一条不含附件的短文本回执；请检查投递状态。", "warning");
    }
  } catch {
    showBanner(byId("ops-feedback"), "确认请求失败，请稍后重试。", "warning");
  } finally {
    btn.disabled = false;
  }
}

for (const btn of document.querySelectorAll("[data-toggle]")) {
  btn.addEventListener("click", async () => {
    const channel = btn.dataset.toggle;
    const enabled = btn.dataset.nextEnabled === "true";
    btn.disabled = true;
    try {
      const r = await fetch(apiPath("toggle"), {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channel, enabled })
      });
      if (r.status === 401) { location.assign("/admin/login"); return; }
      if (r.ok) {
        showBanner(byId("ops-feedback"), labels[channel] + "渠道已" + (enabled ? "启用" : "暂停") + "。", "good");
        await refresh();
      } else {
        showBanner(byId("ops-feedback"), "切换渠道状态失败（HTTP " + r.status + "）。", "warning");
      }
    } catch {
      showBanner(byId("ops-feedback"), "切换渠道请求异常，请稍后重试。", "warning");
    } finally {
      btn.disabled = false;
    }
  });
}

for (const eyeBtn of document.querySelectorAll("[data-secret-eye]")) {
  eyeBtn.addEventListener("click", async () => {
    const ch = eyeBtn.dataset.secretEye;
    const form = document.querySelector('form[data-channel="' + ch + '"]');
    const secretInput = form?.elements.secret;
    if (!secretInput) return;
    if (eyeBtn.getAttribute("aria-pressed") === "true") {
      clearTimeout(secretMaskTimers[ch]);
      setSecretMaskUI(ch, false);
      return;
    }
    if (secretInput.dataset.masked === "true" || (!secretInput.value && !secretInput.required)) {
      eyeBtn.disabled = true;
      try {
        const r = await fetch(apiPath("reveal"), {
          method: "POST", cache: "no-store", credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ channel: ch, revealSecret: true })
        });
        if (r.status === 401) { location.assign("/admin/login"); return; }
        if (!r.ok) {
          showBanner(form.querySelector("output"), "暂无法读取已存密钥（HTTP " + r.status + "）。", "warning");
          return;
        }
        const data = await r.json();
        if (typeof data.secret !== "string" || !data.secret) {
          showBanner(form.querySelector("output"), "已保存密钥不可读取。", "warning");
          return;
        }
        setSecretMaskUI(ch, true, data.secret);
      } catch {
        showBanner(form.querySelector("output"), "读取密钥请求失败，请稍后重试。", "warning");
        return;
      } finally {
        eyeBtn.disabled = false;
      }
    } else {
      setSecretMaskUI(ch, true);
    }
    clearTimeout(secretMaskTimers[ch]);
    secretMaskTimers[ch] = setTimeout(() => setSecretMaskUI(ch, false), 60000);
  });
}

for (const form of document.querySelectorAll("form[data-channel]")) {
  const ch = form.dataset.channel;
  const secretInput = form.elements.secret;
  if (secretInput) {
    secretInput.addEventListener("beforeinput", () => {
      if (byId("stored-secret-" + ch)?.hidden === false) setSecretMaskUI(ch, false);
      if (secretInput.dataset.masked === "true") {
        secretInput.value = "";
        delete secretInput.dataset.masked;
      }
    });
    secretInput.addEventListener("input", () => {
      if (secretInput.dataset.masked === "true") {
        secretInput.value = secretInput.value.replace(/•/g, "");
        delete secretInput.dataset.masked;
      }
    });
  }
  for (const el of form.querySelectorAll("input, textarea")) {
    const edited = () => { dirtyForms[ch] = true; formRevision[ch]++; };
    el.addEventListener("input", edited);
    el.addEventListener("change", edited);
  }
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const revision = formRevision[ch];
    const button = form.querySelector("button[type=submit]");
    if (button.disabled) return;
    const output = form.querySelector("output");
    button.disabled = true;
    try {
      const accountVal = form.elements.account.value.trim();
      const rawSecret = form.elements.secret.dataset.masked === "true" ? "" : form.elements.secret.value;
      const body = {
        account: ch === "weixin" && !accountVal ? "weixin-bot" : accountVal,
        secret: rawSecret,
        allowedSenders: form.elements.senders.value.split(/\\s+/).filter(Boolean),
        approvalSenders: form.elements.approvers.value.split(/\\s+/).filter(Boolean),
        enabled: form.elements.enabled.checked
      };
      if (form.elements.fallbacks) {
        const pairs = form.elements.fallbacks.value.split(/\\r?\\n/).map((line) => line.trim()).filter(Boolean).map((line) => line.split(/\\s+/));
        if (pairs.some((parts) => parts.length !== 3)) {
          showBanner(output, "每条企微兜底绑定应包含三个 ID：微信收件人、企微机器人、企微收件人。", "warning");
          return;
        }
        body.wecomFallbacks = pairs.map(([weixinChat, wecomAccount, wecomChat]) => ({ weixinChat, wecomAccount, wecomChat }));
      }
      const r = await fetch(apiPath(ch), {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      if (r.status === 401) { location.assign("/admin/login"); return; }
      const responseBody = await r.json().catch(() => ({}));
      const msg = r.ok ? "配置已保存。"
        : saveErrors[responseBody.error] || (r.status === 409 ? "存在正在处理的任务或当前实例未开放托管，请等任务完成后再替换密钥。"
        : "配置保存失败，请检查输入格式，并确认审批人员都在允许的发送者名单内。");
      showBanner(output, msg, r.ok ? "good" : "warning");
      if (r.ok && revision !== formRevision[ch]) {
        showBanner(output, "上次提交已保存，当前改动尚未保存。");
        await refresh();
      } else if (r.ok) {
        dirtyForms[ch] = false;
        setSecretMaskUI(ch, false);
        form.elements.secret.value = MASKED_SENTINEL;
        form.elements.secret.dataset.masked = "true";
        await refresh(true);
      }
    } catch {
      showBanner(output, "未收到保存结果，请先刷新状态再决定是否重试。", "warning");
    } finally {
      button.disabled = false;
    }
  });
}

byId("wake-btn").addEventListener("click", async () => {
  const btn = byId("wake-btn");
  btn.disabled = true;
  showBanner(byId("ops-feedback"), "正在唤醒托管调度器并增量扫描会话与 Outbox…");
  try {
    const r = await fetch(apiPath("wake"), { method: "POST", credentials: "same-origin" });
    if (r.status === 401) { location.assign("/admin/login"); return; }
    if (r.ok) {
      showBanner(byId("ops-feedback"), "已完成全量会话对账与 Outbox 增量同步。", "good");
      await refresh();
    } else {
      showBanner(byId("ops-feedback"), "同步唤醒返回 HTTP " + r.status, "warning");
    }
  } catch {
    showBanner(byId("ops-feedback"), "同步请求超时或网络异常。", "warning");
  } finally {
    btn.disabled = false;
  }
});

byId("conn-btn").addEventListener("click", async () => {
  const btn = byId("conn-btn");
  btn.disabled = true;
  showBanner(byId("ops-feedback"), "正在探测微信 iLink 网关与企业微信长连接网关…");
  try {
    const r = await fetch(apiPath("connectivity"), { method: "POST", credentials: "same-origin" });
    if (r.status === 401) { location.assign("/admin/login"); return; }
    const d = await r.json();
    if (r.ok) {
      const wxText = d.weixin?.configured === false ? "未配置" : (d.weixin?.ok ? "鉴权读取正常" : "失败 (" + (d.weixin?.error ?? "unknown") + ")");
      const wcText = d.wecom?.ok ? "WebSocket 101 握手正常" : "失败 (" + (d.wecom?.error ?? d.wecom?.status ?? "unknown") + ")";
      showBanner(byId("ops-feedback"), "网关连通性探测完成：微信 iLink [" + wxText + "] · 企业微信 [" + wcText + "]", (d.weixin?.ok || d.weixin?.configured === false) && d.wecom?.ok ? "good" : "warning");
      await refresh();
    } else {
      showBanner(byId("ops-feedback"), "网关探测失败（HTTP " + r.status + "）", "warning");
    }
  } catch {
    showBanner(byId("ops-feedback"), "网关探测请求失败，请稍后重试。", "warning");
  } finally {
    btn.disabled = false;
  }
});

const pushForm = byId("push-form");
let pushRevision = 0;
// Rechecking the same unconfirmed request must not enqueue it twice.
const uncertainPushes = new Map();
const editPush = () => { pushRevision++; };
pushForm.addEventListener("input", editPush);
pushForm.addEventListener("change", editPush);
pushForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = pushForm.querySelector("button[type=submit]");
  const out = byId("push-feedback");
  const text = pushForm.elements.text.value.trim();
  if (!text || btn.disabled) return;
  const revision = pushRevision;
  const payload = { channel: pushForm.elements.channel.value, text };
  const chat = pushForm.elements.chat.value.trim();
  if (chat) payload.chat = chat;
  const intent = JSON.stringify(payload);
  payload.id = uncertainPushes.get(intent) || crypto.randomUUID();
  uncertainPushes.set(intent, payload.id);
  btn.disabled = true;
  showBanner(out, "正在提交主动推送任务…");
  try {
    const r = await fetch(apiPath("push"), {
      method: "POST", credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (r.status === 401) { location.assign("/admin/login"); return; }
    const d = await r.json();
    const state = d.delivery_state;
    const target = d.chat || chat;
    const receipt = "任务 #" + d.task_id + " · " + (labels[d.channel] || "自动选择")
      + (target ? " · 目标会话 " + target : "");
    if (state === "unknown") {
      showBanner(out, receipt + " · 投递结果待核对，请先确认收件情况，避免重复发送。", "warning");
    } else if (state === "cancelled") {
      uncertainPushes.delete(intent);
      showBanner(out, receipt + " · 投递已取消，请核对收件人授权。", "warning");
    } else if (r.ok && d.ok) {
      uncertainPushes.delete(intent);
      showBanner(out, receipt + " · " + (phases[state] || "已入队"), "good");
      if (revision === pushRevision) pushForm.elements.text.value = "";
      setTimeout(() => void refresh(), 800);
    } else {
      const messages = {
        explicit_channel_required: "此收件人 ID 在两个渠道都存在，请明确选择微信或企业微信。",
        file_owner_unresolved: "该会话还未绑定虚机，请先在对应渠道发起对话。",
        file_recipient_required: "发送附件需要指定目标会话 ID。",
        invalid_push_files: "请检查文件路径，每行一个 workspace 文件，最多 6 个。",
        recipient_not_allowed: "目标会话未获授权，请检查白名单。",
      };
      if (r.status < 500) uncertainPushes.delete(intent);
      showBanner(out, messages[d.error] || (r.status >= 500 ? "推送结果待核对，请先查看投递记录。"
        : "推送未成功（HTTP " + r.status + "）。"), "warning");
    }
  } catch {
    showBanner(out, "未收到推送回执，请先核对投递记录。再次提交相同内容会复用原请求编号。", "warning");
  } finally {
    btn.disabled = false;
  }
});

byId("push-clear").addEventListener("click", () => {
  editPush();
  pushForm.elements.text.value = "";
  showBanner(byId("push-feedback"), "");
  pushForm.elements.text.focus();
});

for (const button of document.querySelectorAll("[data-add-bot]")) {
  button.addEventListener("click", () => {
    location.assign("/admin/managed/bots/" + button.dataset.addBot + "-" + crypto.randomUUID());
  });
}
async function loadExtraBots() {
  const status = byId("bot-directory-status");
  if (!status) return;
  try {
    const r = await fetch("/admin/managed/bots", { cache: "no-store", credentials: "same-origin" });
    if (!r.ok) throw Error("list");
    const { bots } = await r.json();
    for (const kind of ["weixin","wecom"]) {
      const list = byId("bot-list-" + kind);
      const rows = bots.filter((bot) => bot.channel === kind);
      const rendered = rows.map((bot) => {
        const item = document.createElement("li");
        item.dataset.additionalBot = "true";
        const link = document.createElement("a");
        link.className = "bot-platform__row";
        link.href = "/admin/managed/bots/" + encodeURIComponent(bot.slot);
        const name = document.createElement("span");
        name.className = "bot-platform__name";
        name.textContent = bot.account;
        link.setAttribute("aria-label", "管理" + (kind === "weixin" ? "微信" : "企微") + "机器人 " + bot.account);
        const route = document.createElement("span");
        route.className = "bot-platform__route";
        route.textContent = "管理 →";
        link.append(name, route);
        item.append(link);
        return item;
      });
      for (const old of list.querySelectorAll("[data-additional-bot]")) old.remove();
      list.append(...rendered);
    }
    status.textContent = bots.length === 0 ? "暂无附加机器人，点击对应渠道的添加按钮即可配置。" : "";
  } catch { status.textContent = "暂无法读取附加机器人列表。"; }
}
if (botScope) {
  const pushSelect = pushForm.elements.channel;
  pushSelect.value = botScope;
  for (const option of pushSelect.options) if (option.value !== botScope) option.hidden = true;
}
byId("refresh").addEventListener("click", () => { void refresh(); void loadExtraBots(); });
void loadExtraBots();
void refresh();
${weixinPairingScript}
${!scope ? openChatPanelScript : ""}
${mobileManaged}
setInterval(() => { if (!document.hidden && !byId("managed-shell").hidden) void refresh(); }, 20000);
`,
  }, !!bot || entry === "channels");
}
