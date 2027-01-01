import { installHead } from "./admin-install";
import { mobileConsole } from "./mobile-console";
import { mobileAccounts } from "./mobile-accounts";
import { mobileStyles } from "./mobile-styles";
import { MAX_COOKIE_LENGTH } from "./admin-input";
import { MAX_GADGET_BODY_BYTES } from "./gadget";
import { adminScript } from "./admin-script";
import { adminStyles } from "./admin-styles";

const paths = {
  relay: '<path fill="currentColor" stroke="none" d="M1 9 16 1v9L1 18zm9 6 15-8v9l-15 8z"/>',
  key: '<circle cx="8" cy="9" r="4"/><path d="m11 12 9 9m-3-3 3-3m-6 0 3-3"/>',
  cloud: '<path d="M7 18a4 4 0 1 1 .4-8A6 6 0 0 1 19 11.5a3.3 3.3 0 0 1-.5 6.5Z"/>',
  check: '<path d="m6 12 4 4 8-8"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>',
  refresh: '<path d="M20 10a8 8 0 1 0-2 8m2-13v5h-5"/>',
  play: '<circle cx="12" cy="12" r="10"/><path fill="currentColor" stroke="none" d="m10 7 7 5-7 5V7Z"/>',
  wechat: '<path d="M13 16a9 9 0 0 1-5 .4L4 19l.5-3.8a6.5 6.5 0 0 1-2-4.6C2.5 6.9 5.7 4 10 4s7.5 2.9 7.5 6.6"/><path d="M22 15.2c0-2.8-2.6-4.9-5.8-4.9s-5.8 2.1-5.8 4.9 2.6 5 5.8 5a7 7 0 0 0 2.1-.3l2.6 1.7-.4-3a4.2 4.2 0 0 0 1.5-3.4Z"/><path stroke-width="2.5" d="M7 9h.1m5.6 0h.1m1 5.4h.1m4 0h.1"/>',
  wecom: '<path d="M14 18a10 10 0 0 1-5.2.5L4 21l.8-4a7.6 7.6 0 0 1-2.3-5.3c0-4.1 3.6-7.4 8-7.4 4.5 0 8.1 3.3 8.1 7.4"/><circle cx="17.5" cy="16" r="2"/><circle cx="21" cy="19.5" r="1.6"/><circle cx="14.3" cy="21" r="1.6"/><path d="m16.7 17.9-1.6 1.8m3.7-2.4 1.1 1"/>',
};

export function icon(name: keyof typeof paths) {
  return `<svg class="icon" viewBox="0 0 26 26" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
}

/** Both consoles use the same navigation and environment marker. */
export function consoleHeader(local: boolean, signedIn: boolean, page: "accounts" | "managed") {
  return `<header class="masthead">
    <div class="masthead-inner">
      <div class="brand">${icon("relay")}<span>Muse Relay</span></div>
      <nav aria-label="控制台导航">
        <a href="/admin"${page === "accounts" ? ' aria-current="page"' : ""}>${icon("key")}Cookie 管理</a>
        <a href="/admin/managed"${page === "managed" ? ' aria-current="page"' : ""}>${icon("wechat")}渠道托管</a>
      </nav>
      <div class="account-actions">
        <span class="environment"><span aria-hidden="true"></span>${local ? "本地预览" : "生产环境"}</span>
        ${signedIn ? '<form action="/admin/logout" method="post"><button class="quiet" type="submit">退出登录</button></form>' : '<a class="login-link" href="/admin/login">登录管理</a>'}
      </div>
    </div>
  </header>`;
}

/** Decorative relay lines, independent of account data. */
export const relayLines = `<svg class="relay-lines" viewBox="0 0 500 180" fill="none" stroke="currentColor" aria-hidden="true">
  ${Array.from({ length: 23 }, (_, i) =>
    `<path d="M0 ${195 + i * 3} C210 ${12 + i * 10} 306 ${298 - i * 4} 515 ${5 + i * 6}"/>`).join("")}
</svg>`;

export function adminPage(local = false, signedIn = false): Response {
  return consoleDocument(local, signedIn);
}

export interface ManagedPanel {
  markup: string;
  script: string;
  styles: string;
  bot: boolean;
}

/** Keep the second form tree inert until its first mobile visit. */
export function consoleDocument(local: boolean, signedIn: boolean, managed?: ManagedPanel, startManaged = false) {
  const nonce = crypto.randomUUID();
  const accounts = managed?.bot ? "" : accountMarkup(local, signedIn);
  const combined = managed && !managed.bot;
  const title = startManaged ? "CF 渠道托管" : "Cookie 账号池";
  return htmlResponse(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${installHead}
<title>${title} · Muse Relay</title>
<style nonce="${nonce}">${adminStyles}${managed?.styles ?? ""}${signedIn ? mobileStyles : ""}</style>
</head>
<body data-authenticated="${signedIn}"${combined ? " data-combined" : ""}>
${startManaged ? managed!.markup : accounts}
${combined ? `<template id="alternate">${startManaged ? accounts : managed.markup}</template>` : ""}
<script nonce="${nonce}">
${signedIn ? mobileConsole : ""}
${combined ? `
function startAccounts() {
${adminScript}
${mobileAccounts}
}
function startManaged() {
${managed.script}
}
startConsole(startAccounts, startManaged);` : managed?.script ?? adminScript + (signedIn ? mobileAccounts : "")}
</script>
</body>
</html>`, nonce, 200, !!managed);
}

function accountMarkup(local: boolean, signedIn: boolean) {
  return `<div class="shell" id="accounts-shell">
  ${consoleHeader(local, signedIn, "accounts")}
  <main class="main">
    <header class="heading heading-bar">
      <div>
        <h1>Cookie 账号池</h1>
        <p>管理 Muse 账号、分配渠道并设置故障切换策略。</p>
      </div>
      <div class="heading-actions">
        <button class="secondary" id="open-batch-import" type="button" ${signedIn ? "" : "disabled"}>批量导入</button>
        <button class="primary" id="open-add-account" type="button" ${signedIn ? "" : "disabled"}>＋ 新增账号</button>
      </div>
    </header>

    <section class="metrics" aria-label="凭证与续期概览">
      ${relayLines}
      <article class="panel metric">
        <div class="metric-top">
          <div class="metric-label">Cookie 状态</div>
          <span class="tag" id="selected-account-badge">主账号</span>
        </div>
        <div class="metric-value"><span id="cookie-icon" class="health-icon" hidden>${icon("check")}</span><span id="cookie-state">查询中</span></div>
        <div class="metric-note" id="cookie-note">最近一次验证结果</div>
      </article>
      <article class="panel metric">
        <div class="metric-top">
          <div class="metric-label">每日自动续期</div>
          <span class="tag">北京时间 04:54</span>
        </div>
        <div class="metric-value metric-time" id="renewal-time">—</div>
        <div class="metric-note" id="renewal-note">登录后查看最近续期记录</div>
      </article>
      <article class="panel metric">
        <div class="metric-top">
          <div class="metric-label">Worker 自动审批</div>
          <button class="secondary btn-sm" id="poll-approvals" type="button" ${signedIn ? "" : "disabled"}>立即轮询</button>
        </div>
        <div class="metric-value approval-metric-val">${icon("play")}<span id="approval-state">待查询</span></div>
        <div class="metric-note" id="approval-note">审批范围以 Worker 配置为准</div>
        <div class="chip-row" id="approval-stats" hidden></div>
      </article>
    </section>

    <section class="panel overview section-block" id="accounts-panel" aria-labelledby="accounts-title">
      <div class="pool-toolbar">
        <div class="pool-title-group">
          <div class="heading-with-badge">
            <h2 id="accounts-title">账号管理</h2>
            <div class="pool-stats-pills" id="pool-stats-pills" ${signedIn ? "" : "hidden"}>
              <span class="tag" id="pool-stat-enabled">已开启 —</span>
              <span class="tag" id="pool-stat-healthy">健康可用 —</span>
              <span class="tag" id="pool-stat-alert" hidden></span>
            </div>
          </div>
          <p class="muted">启用的账号参与调度。遇到连接异常或冷却时，自动切换到其他可用账号。</p>
        </div>

        <div class="pool-controls" ${signedIn ? "" : "hidden"}>
          <label class="strategy-picker" title="参考 muse2api 多账号调度策略">
            <span>调度策略</span>
            <select id="pool-strategy">
              <option value="failover">首选优先 + 故障切换</option>
              <option value="round_robin">轮询均衡 (Round Robin)</option>
              <option value="lru">最少使用优先 (LRU)</option>
            </select>
          </label>
          <button class="secondary btn-sm" id="renew-all-btn" type="button">全部续期</button>
          <button class="secondary btn-sm" id="check" type="button">${icon("refresh")}刷新</button>
        </div>
      </div>

      ${signedIn ? "" : '<p class="login-prompt">登录后可以开启多个账号、调整调度策略、弹窗更换 Cookie 与测活。<a href="/admin/login">前往登录 →</a></p>'}
      <div class="table-wrap" ${signedIn ? "" : "hidden"}>
        <table class="data-table">
          <thead>
            <tr>
              <th class="col-toggle">启用</th>
              <th>账号与可用渠道</th>
              <th>健康状态</th>
              <th>调用统计 / 最近验证</th>
              <th class="col-actions">操作</th>
            </tr>
          </thead>
          <tbody id="accounts-table-body"><tr><td colspan="5" class="muted">正在加载账号池…</td></tr></tbody>
        </table>
      </div>
      <output id="feedback" role="status" aria-live="polite"></output>
      <output id="account-feedback" class="status-banner" role="status" hidden></output>
      <noscript>请开启 JavaScript 后使用管理页。</noscript>
    </section>

    ${signedIn ? `<section class="panel overview section-block" aria-labelledby="manual-approvals-title">
      <div class="pool-toolbar approval-mode">
        <div class="pool-title-group">
          <h2 id="approval-mode-title">自动审批方式</h2>
          <p id="approval-mode-note" role="status">正在读取账号池设置…</p>
        </div>
        <div class="strategy-picker">
          <select id="automatic-approval-mode" aria-labelledby="approval-mode-title" aria-describedby="approval-mode-note" disabled>
            <option value="" hidden>未读取</option>
            <option value="allow_once">放行一次</option>
            <option value="allow_always">永久放行</option>
          </select>
        </div>
      </div>
      <div class="pool-toolbar">
        <h2 id="manual-approvals-title">待人工审批</h2>
        <div class="pool-controls">
          <label class="strategy-picker"><span>Muse 账号</span><select id="manual-approval-account"><option value="primary-account">主账号</option></select></label>
          <button class="secondary btn-sm" id="manual-approvals-load" type="button">查询待审批</button>
          <button class="secondary btn-sm" id="manual-approvals-more" type="button" hidden>加载更多</button>
        </div>
      </div>
      <p class="muted" id="manual-approval-list-note" role="status"></p>
      <p id="manual-approval-feedback" role="status"></p>
      <div class="table-wrap" id="manual-approval-table" hidden>
        <table class="data-table">
          <thead><tr><th scope="col">请求</th><th scope="col">过期时间</th><th scope="col">操作</th></tr></thead>
          <tbody id="manual-approval-rows"></tbody>
        </table>
      </div>
    </section>` : ""}

    <section class="panel overview section-block" aria-labelledby="channels-title">
      <div class="panel-heading">
        <div>
          <h2 id="channels-title">渠道网关连接状态</h2>
          <p class="muted">渠道分配仅影响新会话，已有会话继续使用原账号。</p>
        </div>
        ${signedIn ? '<a class="secondary btn-sm link-btn" href="/admin/managed">进入渠道托管控制台 →</a>' : `<span class="relay-mark">${icon("relay")}</span>`}
      </div>
      <ul class="channels channels-grid">
        <li>${icon("wechat")}<div><strong>微信网关</strong><span class="channel-detail" id="weixin-detail">Worker 中转</span></div><span class="tag" id="weixin-state">查询中</span></li>
        <li>${icon("wecom")}<div><strong>企业微信网关</strong><span class="channel-detail" id="wecom-detail">Worker 中转</span></div><span class="tag" id="wecom-state">查询中</span></li>
      </ul>
    </section>

    <div class="modal-backdrop" id="cookie-modal" role="dialog" aria-modal="true" aria-labelledby="edit-title" hidden>
      <div class="modal-dialog panel">
        <div class="modal-header">
          <div class="heading-with-badge">
            <h2 id="edit-title">更换账号 Cookie</h2>
            <span class="tag" id="modal-account-badge">主账号 (primary-account)</span>
          </div>
          <button class="quiet btn-sm modal-close" id="close-cookie-modal" type="button" aria-label="关闭弹窗">✕ 关闭</button>
        </div>
        <form id="editor" method="post" autocomplete="off">
          <fieldset ${signedIn ? "" : "disabled"}>
            <div id="modal-new-account-fields" class="modal-account-fields" hidden>
              <div class="inline-fields">
                <label>账号备注名称<input id="new-account-label" name="label" maxlength="40" placeholder="例如：备用二号 / 工作号"></label>
                <label>账号标识 ID（可选）<input id="new-account-id" name="id" maxlength="31" placeholder="留空自动生成，或填字母数字如 muse-2"></label>
              </div>
              <div class="modal-toggles-row">
                <label class="toggle"><input id="new-account-enabled" name="enabled" type="checkbox" checked>验证通过后立即开启（加入多开调度池）</label>
                <label class="toggle"><input id="new-account-default" name="set_default" type="checkbox">设为首选兜底账号</label>
              </div>
              <div class="account-channel-options" role="group" aria-label="新账号可用渠道">
                <span class="account-channel-title">可用渠道（可多选）</span>
                <label><input id="new-account-weixin" type="checkbox" checked>微信</label>
                <label><input id="new-account-wecom" type="checkbox" checked>企微</label>
              </div>
            </div>

            <div class="current-cookie" id="modal-current-cookie-wrap">
              <div class="current-cookie-bar">
                <label for="current-cookie">当前已存 Cookie</label>
                <button class="quiet btn-sm" id="reveal-cookie" type="button" aria-controls="current-cookie" aria-expanded="false">显示已存 Cookie</button>
                <button class="quiet btn-sm" id="copy-cookie" type="button" hidden>复制</button>
              </div>
              <textarea id="current-cookie" readonly hidden autocomplete="off" spellcheck="false"></textarea>
            </div>

            <div class="modal-split-grid">
              <div class="modal-input-pane">
                <div class="cookie-label-bar">
                  <label for="cookie" id="cookie-input-label">粘贴扩展 JSON 或 Cookie</label>
                  <div class="cookie-quick-tools">
                    <button class="secondary btn-sm" type="button" data-cookie-paste="main">📋 粘贴剪贴板</button>
                    <button class="secondary btn-sm" type="button" data-cookie-file-btn="main">📂 导入 JSON</button>
                    <input type="file" accept=".json,application/json,.txt" data-cookie-file="main" hidden>
                    <button class="quiet btn-sm" id="clear" type="button">清空</button>
                  </div>
                </div>
                <textarea id="cookie" placeholder="在此粘贴浏览器扩展复制的 cookies.json / muse-credentials.json，或单行 Cookie 请求头…" maxlength="${MAX_COOKIE_LENGTH * 10}" autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="hint"></textarea>
                <small id="hint">支持直接粘贴扩展复制的 JSON 或 <code>名称=值; 名称2=值2</code>，右侧实时同步预览</small>
              </div>

              <div class="modal-preview-pane">
                <div class="cookie-label-bar">
                  <label>实时解析预览</label>
                  <span class="tag" id="preview-status-badge">等待输入</span>
                </div>
                <div class="cookie-preview-card" id="main-cookie-preview">
                  <div class="cookie-preview-empty">
                    <strong>等待粘贴或导入 JSON 凭证</strong>
                    <p>在左侧粘贴浏览器扩展导出的 <code>cookies.json</code> / <code>muse-credentials.json</code> 或 Cookie 请求头，此处将实时展示识别状态、<code>HttpOnly</code> 统计、虚拟机 ID 与脱敏键值胶囊。</p>
                  </div>
                </div>
              </div>
            </div>

            <output id="modal-feedback" class="status-banner" role="status" aria-live="polite" hidden></output>

            <div class="modal-footer">
              <button class="secondary" id="cancel-cookie-modal" type="button">取消</button>
              <button class="primary" id="modal-submit-btn" type="submit">验证并保存</button>
            </div>
          </fieldset>
        </form>
      </div>
    </div>

    ${signedIn ? `<dialog class="modal-dialog panel gadget-dialog" id="gadget-dialog" aria-labelledby="gadget-title">
      <div class="modal-header">
        <div class="heading-with-badge"><h2 id="gadget-title">添加 Gadget 凭证</h2><span class="tag" id="gadget-account"></span></div>
      </div>
      <p class="muted" id="gadget-status">验证设备令牌能否发现 Muse VM。</p>
      <button type="button" class="secondary" id="gadget-probe" hidden>Gadget 独立测试</button>
      <output class="status-banner" id="gadget-probe-result" role="status" aria-live="polite" hidden></output>
      <form id="gadget-editor" method="post" autocomplete="off" data-max-bytes="${MAX_GADGET_BODY_BYTES}" aria-describedby="gadget-status">
        <label for="gadget-json">粘贴 Gadget 凭证 JSON</label>
        <textarea id="gadget-json" maxlength="${MAX_GADGET_BODY_BYTES}" placeholder="粘贴 gadget-credentials.json 的完整内容" spellcheck="false" autocapitalize="off"></textarea>
        <label for="gadget-file">Gadget 凭证文件</label>
        <input id="gadget-file" type="file" accept=".json,application/json" aria-describedby="gadget-file-hint">
        <small id="gadget-file-hint">也可以直接选择导出的 <code>gadget-credentials.json</code>。</small>
        <output class="status-banner" id="gadget-feedback" role="status" aria-live="polite" hidden></output>
        <div class="modal-footer">
          <button class="secondary" id="gadget-cancel" type="button">取消</button>
          <button class="primary" id="gadget-submit" type="submit">验证并保存</button>
        </div>
      </form>
    </dialog>` : ""}

    <footer class="footer"><span>${icon("lock")}凭证仅用于 Muse 验证与连接</span><span>所有时间均为北京时间</span></footer>
  </main>
</div>`;
}

export function adminLoginPage(error = "", status = 200): Response {
  const nonce = crypto.randomUUID();
  const errorText = error ? '<p class="login-error" role="alert">' + error + '</p>' : "";
  return htmlResponse(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
${installHead}
<title>登录管理台 · Muse Relay</title>
<style nonce="${nonce}">${adminStyles}</style>
</head>
<body class="login-page">
<main class="login-card">
  <div class="login-brand"><div class="brand">${icon("relay")}<span>Muse Relay</span></div>${relayLines}</div>
  <h1>登录管理台</h1>
  <p>使用管理密钥访问账号池与渠道托管。</p>
  <form action="/admin/login" method="post">
    <label for="password">管理密钥</label>
    <input id="password" name="password" type="password" maxlength="512" autocomplete="current-password" required autofocus>
    ${errorText}
    <button class="primary" type="submit">登录</button>
  </form>
  <a class="back-link" href="/admin">返回状态概览</a>
</main>
</body>
</html>`, nonce, status);
}

function htmlResponse(html: string, nonce: string, status = 200, managed = false): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; manifest-src 'self'; img-src ${managed ? "data: " : ""}'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    },
  });
}
