export const weixinPairingPanel = `
  <div class="wx-pairing">
    <div class="wx-pairing__header">
      <strong>微信扫码授权</strong>
      <span>iLink</span>
    </div>
    <div class="actions">
      <button id="wx-qr-start" class="primary" type="button">添加授权</button>
      <button id="wx-qr-cancel" class="secondary" type="button" hidden>取消扫码</button>
    </div>
    <p class="muted">按上方按钮才生成二维码。添加时请在微信里选择尚未配置的机器人；原有配置可在账号列表中管理。</p>
    <div id="wx-qr-box" class="wx-qr-box" hidden>
      <img id="wx-qr-image" alt="微信 iLink 授权二维码" width="220" height="220">
    </div>
    <form id="wx-qr-code" autocomplete="off" hidden>
      <label>微信配对码 <input name="code" inputmode="numeric" pattern="[0-9]{4,8}" maxlength="8" required autocomplete="one-time-code"></label>
      <button class="secondary" type="submit">提交配对码</button>
    </form>
    <button id="wx-qr-apply" class="primary" type="button" hidden>保存扫码配置</button>
    <output id="wx-qr-status" class="status-banner" role="status" hidden></output>
  </div>`;

export const weixinPairingStyle = `
  .wx-pairing { display:grid; gap:9px; margin:15px 0 13px; padding:13px;
    border-radius:10px; border:1px solid #d9e1d4; background:#f1f5ed; }
  .wx-pairing__header { display:flex; align-items:center; gap:8px; color:#345540; font-size:13px; }
  .wx-pairing__header span { padding:1px 7px; border-radius:999px; background:#dce9d9; font-size:10px; font-weight:700; }
  .wx-pairing > p { margin:0; }
  .wx-qr-box { width:max-content; max-width:100%; padding:8px; background:#fff; border:1px solid #d5dfd2; border-radius:11px; }
  .wx-qr-box img { display:block; max-width:100%; height:auto; image-rendering:pixelated; }
  .wx-pairing [hidden] { display:none !important; }
  .wx-pairing > button, .wx-pairing form button { justify-self:start; }
`;

export const weixinPairingScript = String.raw`
{
  const startBtn = byId("wx-qr-start"), cancelBtn = byId("wx-qr-cancel"), applyBtn = byId("wx-qr-apply");
  const qrBox = byId("wx-qr-box"), qrImage = byId("wx-qr-image"), codeForm = byId("wx-qr-code"), out = byId("wx-qr-status");
  let id = "", tick, epoch = 0;
  const status = (text, tone) => showBanner(out, text, tone);
  const finish = () => {
    epoch++;
    clearTimeout(tick);
    id = "";
    qrBox.hidden = codeForm.hidden = applyBtn.hidden = cancelBtn.hidden = true;
    qrImage.removeAttribute("src");
    codeForm.reset();
    startBtn.disabled = applyBtn.disabled = cancelBtn.disabled = false;
  };
  async function qrRequest(action, props = {}) {
    const res = await fetch(apiPath("weixin/qr"), {
      method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...props }),
    });
    if (res.status === 401) { location.assign("/admin/login"); throw Error("unauthorized"); }
    return { ok: res.ok, body: await res.json() };
  }
  const errors = {
    ...saveErrors,
    pairing_expired: "二维码已过期，请重新生成。",
    pairing_configuration_changed: "微信配置已被修改，请刷新后重新扫码。",
    channel_configuration_changed: "微信配置已被修改，请刷新后重新扫码。",
    qr_unavailable: "未能获取微信二维码，请重试或手动配置。",
    pairing_busy: "扫码请求正在处理中，请稍后重试。",
    tasks_must_be_reconciled_before_configuration_change: "还有微信任务未处理完，稍后再保存。",
    staging_channels_disabled: "此环境未启用托管渠道，不能保存为启用状态。",
  };
  async function poll(run, code) {
    let result;
    try { result = await qrRequest("status", { id, ...(code ? { code } : {}) }); }
    catch { result = { ok: false, body: {} }; }
    if (run !== epoch || !id) return;
    const { ok, body } = result;
    if (!ok) {
      if (!body.error || body.error === "pairing_busy") {
        status("暂未收到微信状态，正在重试…");
        tick = setTimeout(() => poll(run), 3000);
      } else {
        finish();
        status(errors[body.error] || "扫码失败，请重新生成二维码。", "warning");
      }
      return;
    }
    if (body.status === "confirmed") {
      qrBox.hidden = codeForm.hidden = true;
      qrImage.removeAttribute("src");
      applyBtn.hidden = body.replaces;
      status("微信已确认机器人 " + body.account + "。"
        + (body.replaces ? "它不是当前机器人，不能覆盖。请返回账号列表添加新机器人。"
          : "点「保存扫码配置」应用授权。同一机器人的白名单会保留。"), body.replaces ? "warning" : "good");
      return;
    }
    if (body.status === "verify_code") {
      qrBox.hidden = true;
      codeForm.hidden = false;
      status(code ? "配对码未被接受，请核对手机显示的数字。" : "请填写微信上显示的配对码。");
      codeForm.elements.code.focus();
      return;
    }
    if (["waiting", "scanned", "retry"].includes(body.status)) {
      if (body.status === "scanned") { codeForm.hidden = true; status("已扫码，请在微信里确认授权。"); }
      if (body.status === "retry") status("微信暂未返回状态，正在重试…");
      tick = setTimeout(() => poll(run), 1900);
      return;
    }
    finish();
    status(({ expired: "二维码已过期，请重新生成。", already_bound: "微信未发放新凭证，未改现有配置。",
      unsupported: "微信未返回适用于此渠道的凭证，请重试或手动配置。" })[body.status] || "扫码未完成，请重试。", "warning");
  }
  startBtn.addEventListener("click", async () => {
    finish();
    const run = epoch;
    startBtn.disabled = true;
    status("正在向微信申请二维码…");
    try {
      const { ok, body } = await qrRequest("start");
      if (run !== epoch) return;
      if (!ok || typeof body.id !== "string" || !/^data:image\/gif;base64,[A-Za-z0-9+/=]+$/.test(body.image)) {
        finish();
        status(errors[body.error] || "未能显示二维码，请重试。", "warning");
        return;
      }
      id = body.id;
      qrImage.src = body.image;
      qrBox.hidden = cancelBtn.hidden = false;
      status("等待扫码：打开手机微信 → 扫一扫。");
      tick = setTimeout(() => poll(run), 1500);
    } catch { if (run === epoch) { finish(); status("未能获取二维码，请重试。", "warning"); } }
  });
  cancelBtn.addEventListener("click", () => {
    const old = id;
    finish();
    status("已取消扫码，未保存配置。");
    if (old) void qrRequest("cancel", { id: old }).catch(() => {});
  });
  codeForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const code = codeForm.elements.code.value;
    codeForm.hidden = true;
    codeForm.reset();
    status("正在校验配对码…");
    void poll(epoch, code);
  });
  applyBtn.addEventListener("click", async () => {
    const run = epoch;
    applyBtn.disabled = cancelBtn.disabled = true;
    try {
      const { ok, body } = await qrRequest("apply", { id });
      if (run !== epoch) return;
      if (ok) {
        finish();
        status("扫码配置已保存。" + (body.enabled ? "" : "微信渠道仍处于暂停，可按需启用。"), "good");
        if (!dirtyForms.weixin) {
          const form = document.querySelector('form[data-channel="weixin"]');
          if (form) setSecretMaskUI("weixin", false);
        }
        await refresh();
        await loadChannelDefaults(true);
      } else {
        if (["pairing_expired", "pairing_configuration_changed", "channel_configuration_changed"].includes(body.error)) finish();
        status(errors[body.error] || "扫码配置保存失败，请刷新后核对当前状态。", "warning");
      }
    } catch { if (run === epoch) status("未收到保存结果，请刷新核对微信渠道状态。", "warning"); }
    finally { if (run === epoch) applyBtn.disabled = cancelBtn.disabled = false; }
  });
}
`;
