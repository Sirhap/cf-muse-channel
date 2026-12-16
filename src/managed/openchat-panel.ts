import { CHAT_BASE_PATH, CHAT_MODEL } from "../openai-chat";
import { OPENCHAT_KEY_PATH, OPENCHAT_KEY_REVEAL_PATH } from "../openchat-keys";

export function openChatPanel(enabled: boolean) {
  return `<section class="panel editor section-block" id="openchat-panel" aria-labelledby="openchat-title">
    <div class="panel-heading">
      <h2 id="openchat-title">OpenChat</h2>
      <span class="tag" data-tone="${enabled ? "good" : "warning"}">${enabled ? "接入已启用" : "接入未配置"}</span>
    </div>
    <p class="muted">在 OpenChat Connect 里添加自定义 OpenAI 提供商。支持文字对话、生成图片和短期 MP4 链接。要发送图片给 Muse 识别，切换到 muse-vision。</p>
    <div class="inline-fields">
      <label>Base URL<input id="openchat-base" type="text" readonly autocomplete="off"></label>
      <label>模型<input value="${CHAT_MODEL}" type="text" readonly></label>
    </div>
    ${enabled ? `<p class="muted" id="openchat-key-status">正在读取附加 Key 状态…</p>
    <div class="actions">
      <button class="primary btn-sm" type="button" id="openchat-generate" disabled>生成 Key</button>
      <button class="secondary btn-sm" type="button" id="openchat-show" hidden>显示 Key</button>
      <button class="secondary btn-sm" type="button" id="openchat-revoke" hidden>撤销附加 Key</button>
    </div>
    <div id="openchat-key-reveal" hidden>
      <label>附加 Key<input id="openchat-key" type="text" readonly autocomplete="off" spellcheck="false"></label>
      <button class="secondary btn-sm" type="button" id="openchat-copy">复制 Key</button>
      <button class="secondary btn-sm" type="button" id="openchat-hide">隐藏 Key</button>
    </div>
    <form id="openchat-restore" autocomplete="off" hidden>
      <label>粘贴旧版生成的附加 Key<input id="openchat-legacy" type="password" maxlength="128" autocomplete="off" spellcheck="false" required></label>
      <button class="secondary btn-sm" type="submit" id="openchat-restore-save">验证并保存旧 Key</button>
    </form>
    <output class="status-banner" id="openchat-feedback" role="status" hidden></output>`
    : '<p class="muted">部署尚未配置聊天 API，暂不能生成 Key。</p>'}
  </section>`;
}

/** Keep the plaintext only in the current view; the status endpoint never returns it. */
export const openChatPanelScript = `
{
  const base = byId("openchat-base");
  if (base) base.value = location.origin + ${JSON.stringify(CHAT_BASE_PATH)};
  const generate = byId("openchat-generate");
  if (generate) {
    const revoke = byId("openchat-revoke");
    const show = byId("openchat-show");
    const restore = byId("openchat-restore");
    const legacy = byId("openchat-legacy");
    const input = byId("openchat-key");
    const reveal = byId("openchat-key-reveal");
    const output = byId("openchat-feedback");
    const status = byId("openchat-key-status");
    const endpoint = ${JSON.stringify(OPENCHAT_KEY_PATH)};
    const revealEndpoint = ${JSON.stringify(OPENCHAT_KEY_REVEAL_PATH)};
    const shell = byId("managed-shell");
    let view = 0;
    let busy = false;
    let issued, revealable, maskTimer;
    function clear() {
      view++;
      clearTimeout(maskTimer);
      input.value = "";
      legacy.value = "";
      reveal.hidden = true;
      showBanner(output, "");
      update();
    }
    function display(key) {
      input.value = key;
      reveal.hidden = false;
      clearTimeout(maskTimer);
      maskTimer = setTimeout(clear, 30_000);
    }
    function update() {
      generate.disabled = busy || issued !== false;
      show.hidden = issued !== true || revealable !== true || !reveal.hidden;
      show.disabled = busy;
      revoke.hidden = issued !== true;
      revoke.disabled = busy;
      restore.hidden = issued !== true || revealable !== false;
      byId("openchat-restore-save").disabled = busy;
      status.textContent = issued === true
        ? revealable ? "已有附加 Key，默认隐藏。点「显示 Key」即可查看和复制。"
          : "旧版只保存了校验值。可粘贴原 Key 加密保存，不会更换或停用它。"
        : issued === false ? "可为新的客户端生成一个独立 Key，原有 Key 不受影响。"
        : busy ? "正在读取附加 Key 状态…" : "暂无法读取附加 Key 状态，请刷新重试。";
    }
    async function change(method, path = endpoint, body) {
      if (busy) return;
      busy = true;
      update();
      const currentView = view;
      try {
        const response = await fetch(path, { method, cache: "no-store", credentials: "same-origin", body,
          headers: body ? {"Content-Type": "text/plain"} : undefined });
        if (response.status === 409 && path === revealEndpoint) {
          if (method === "POST") revealable = false;
          if (view === currentView) showBanner(output, method === "PUT" ? "这个 Key 与当前附加 Key 不匹配。" : "原文不可用，可以粘贴原 Key 恢复查看。", "warning");
          return;
        }
        if (!response.ok) throw Error("openchat_key");
        const data = await response.json();
        if (typeof data.issued === "boolean") {
          issued = data.issued;
          revealable = data.revealable === true;
          if (!issued) {
            input.value = "";
            reveal.hidden = true;
          }
        }
        if (view !== currentView) return;
        if (method === "POST") {
          if (typeof data.key !== "string" || !data.key) throw Error("openchat_key");
          display(data.key);
          showBanner(output, path === endpoint ? "已生成，可复制。Key 将在 30 秒后自动隐藏。" : "Key 将在 30 秒后自动隐藏。", "good");
        } else if (method === "PUT") {
          showBanner(output, "旧 Key 已加密保存。可点「显示 Key」查看和复制。", "good");
        } else if (method === "DELETE") {
          clear();
          showBanner(output, "附加 Key 已撤销。", "good");
        }
      } catch {
        if (path === endpoint) issued = undefined;
        input.value = "";
        reveal.hidden = true;
        if (view === currentView) showBanner(output, "操作未完成，请刷新后重试。", "warning");
      } finally {
        busy = false;
        update();
      }
    }
    generate.addEventListener("click", () => { if (issued === false) void change("POST"); });
    show.addEventListener("click", () => { if (issued && revealable) void change("POST", revealEndpoint); });
    byId("openchat-hide").addEventListener("click", clear);
    restore.addEventListener("submit", (event) => {
      event.preventDefault();
      const key = legacy.value.trim();
      legacy.value = "";
      if (key && issued && revealable === false) void change("PUT", revealEndpoint, key);
    });
    revoke.addEventListener("click", () => {
      if (issued === true && window.confirm("撤销后，使用这个附加 Key 的客户端将无法再发送新请求。确定撤销？")) void change("DELETE");
    });
    byId("openchat-copy").addEventListener("click", async () => {
      if (!input.value) return;
      const currentView = view;
      try {
        await navigator.clipboard.writeText(input.value);
        if (view === currentView) showBanner(output, "Key 已复制。", "good");
      } catch {
        if (view !== currentView) return;
        input.focus();
        input.select();
        showBanner(output, "无法自动复制，已选中 Key，请手动复制。", "warning");
      }
    });
    shell.addEventListener("console-leave", clear);
    shell.addEventListener("console-route", () => { void change("GET"); });
    window.addEventListener("pagehide", clear);
    byId("refresh").addEventListener("click", () => { void change("GET"); });
    void change("GET");
  }
}
`;
