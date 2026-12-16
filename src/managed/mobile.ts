/** Mobile views use the existing scoped API, live status, QR flow and form submissions. */
export const mobileManaged = String.raw`
mobileConsole(byId("managed-shell"), ({ root, main, page, el, action, row, glyph, heading, hero, sheet, show, move, on, undo }) => {
  const overview = page("channels");
  const push = page("push");
  const kinds = botScope ? [botScope] : ["weixin","wecom"];
  on(byId("managed-shell"), "console-leave", () => {
    for (const kind of kinds) setSecretMaskUI(kind, false);
  });
  const feedback = el("div","m-feedback");
  move(byId("ops-feedback"),feedback);
  root.append(feedback);
  const add = action("＋ 添加机器人",()=>{
    const dialog = sheet("添加机器人");
    for (const kind of kinds) {
      const original = document.querySelector('[data-add-bot="' + kind + '"]');
      dialog.append(row(original.textContent,"channels",()=>{ dialog.close(); original.click(); }));
    }
  });
  overview.append(heading("渠道托管",botScope ? null : add));
  const summary = hero();
  const count = el("strong","m-number","—");
  const mark = glyph("check");
  mark.hidden = true;
  const totals = el("div","m-totals");
  for (const [title,id] of [["活跃会话","session-metric"],["排队中",null],["Outbox 偏移","outbox-metric"]]) {
    if (botScope && id === "outbox-metric") continue;
    const item = el("div");
    item.append(el("small","",title));
    if (id) move(byId(id),item);
    else item.append(el("span","m-queued","—"));
    totals.append(item);
  }
  summary.append(el("span","","网关在线"),count,mark,totals);
  overview.append(summary,el("h2","m-section","机器人与渠道"));
  const channelViews = [];
  const scopedTarget = el("p","muted");
  function group(title, icon, parent) {
    const details = el("details","m-group");
    const summary = el("summary","m-line");
    summary.append(glyph(icon),el("span","",title),glyph("arrow"));
    details.append(summary);
    parent.append(details);
    return details;
  }
  for (const kind of kinds) {
    const detail = page(kind);
    const editor = byId("title-" + kind).closest("section");
    const name = labels[kind];
    const prefix = kind === "weixin" ? "wx" : "wc";
    const back = el("a","m-back","‹  返回所有渠道");
    back.href = "/admin/managed";
    detail.append(back,heading(name + "渠道"));
    const card = el("article","m-card m-channel");
    const open = action("",()=>{ location.hash = "title-" + kind; },"m-channel-open");
    const brand = el("span","m-logo m-" + prefix);
    brand.append(byId("title-" + kind).querySelector("svg").cloneNode(true));
    const info = el("span","m-name");
    const desc = el("small","","正在读取机器人");
    info.append(el("strong","",name),desc);
    const badge = el("span","tag","查询中");
    open.append(brand,info,badge,glyph("arrow"));
    const footer = el("div","m-line");
    const last = el("small","","最近通信 —");
    const manage = el("a","","管理渠道");
    manage.href = "#title-" + kind;
    footer.append(last,manage);
    card.append(open,footer);
    if (!botScope) move(byId("bot-list-" + kind),card);
    overview.append(card);
    channelViews.push({kind,prefix,desc,badge,last});

    const identity = el("div","m-card m-identity");
    const state = el("div","m-line");
    state.append(brand.cloneNode(true));
    move(byId("badge-" + kind),state);
    move(byId("toggle-" + kind),state);
    identity.append(state);
    move(byId("meta-" + kind),identity);
    detail.append(identity);
    if (botScope) detail.append(el("p","muted",main.querySelector(".heading p").textContent));
    detail.append(el("h2","m-section","连接与授权"));
    const access = el("div","m-card");
    if (kind === "weixin") {
      const pairing = el("div","m-card");
      detail.append(pairing);
      move(editor.querySelector(".wx-pairing"),group("扫码授权","channels",pairing));
    }
    const form = move(editor.querySelector("form[data-channel]"),detail);
    const permissions = el("div","m-card");
    const credentials = group("机器人凭证","key",access);
    // Keep all editor fields in their original form, including the masked secret.
    const title = el("h2","m-section","权限与路由");
    form.prepend(access,title,permissions);
    for (const field of ["account","secret"]) move(form.elements[field].closest("label"),credentials);
    move(byId("stored-secret-" + kind),credentials);
    for (const [field,title,icon] of [["senders","发送者白名单","accounts"],["approvers","手动审批人员","approvals"],["fallbacks","企业微信兜底","push"]]) {
      if (form.elements[field]) move(form.elements[field].closest("label"),group(title,icon,permissions));
    }
    on(form,"invalid",event=>{
      const parent = event.target.closest(".m-group");
      if (parent) parent.open = true;
    },true);
    if (botScope) {
      const testing = el("a","m-back","向当前机器人推送消息 →");
      testing.href = "#push";
      detail.append(testing);
    }
    undo.push(()=>{ access.remove(); title.remove(); permissions.remove(); });
  }
  if (!botScope) {
    move(byId("bot-directory-status"),overview);
    const openChat = byId("openchat-panel");
    if (openChat) move(openChat,overview);
  }
  const tools = el("div","m-card");
  overview.append(el("h2","m-section","运行工具"),tools);
  const diagnostics = group("网关诊断与调度","pulse",tools);
  move(byId("alarm-summary"),diagnostics);
  move(byId("summary-chips"),diagnostics);
  move(byId("queue-metric-note"),diagnostics);
  if (!botScope) move(byId("runtime-metric-note"),diagnostics);
  move(byId("conn-btn"),diagnostics);
  const sync = row("同步会话与 Outbox","tune",()=>byId("wake-btn").click(),"立即同步");
  tools.append(sync);
  const history = group("任务与投递记录","channels",tools);
  move(byId("recent-tasks-title").closest(".grid-2"),history);
  if (botScope) {
    const scoped = overview.querySelector(".m-channel");
    const extra = el("details","m-scope-tools");
    extra.append(el("summary","","运行状态与诊断"),summary,tools);
    scoped.remove();
    root.querySelector(".m-" + botScope).append(extra);
  }
  mobileChannelStatus = () => {
    if (!latestStatus) return;
    let online = 0;
    for (const {kind,prefix,desc,badge,last} of channelViews) {
      const data = latestStatus.channels?.[kind];
      if (data?.enabled && data.connected) online++;
      const status = byId(prefix + "-metric-state");
      badge.textContent = status.textContent;
      badge.dataset.tone = status.dataset.tone;
      const account = latestStatus.editor_configs?.[kind]?.account;
      desc.textContent = (account || "默认机器人") + " · 白名单 " + (data?.sender_count ?? 0) + " 人";
      if (botScope) scopedTarget.textContent = "仅发送到" + labels[kind] + "机器人「" + (account || "当前账号") + "」的白名单会话。";
      last.textContent = "最近通信 " + fmtShortTime(data?.last_ok);
    }
    count.textContent = online + " / " + kinds.length;
    mark.hidden = online !== kinds.length;
    totals.querySelector(".m-queued").textContent = String(latestStatus.pending?.length ?? 0);
  };
  undo.push(()=>{ mobileChannelStatus = null; });
  mobileChannelStatus();

  const pushTitle = heading("消息推送");
  move(byId("push-clear"),pushTitle);
  push.append(pushTitle);
  if (botScope) {
    if (!scopedTarget.textContent) scopedTarget.textContent = "仅发送到当前机器人的白名单会话。";
    push.append(scopedTarget);
  }
  move(pushForm,push);
  const chat = pushForm.elements.chat;
  const originalHint = chat.placeholder;
  const hint = el("small","m-hint","两个渠道中存在相同的会话 ID 时，请指定渠道。");
  chat.placeholder = "输入会话 ID，留空自动选择";
  if (!botScope) chat.after(hint);
  const message = pushForm.elements.text;
  const description = message.closest("label");
  const originalLabel = document.createDocumentFragment();
  while (description.firstChild !== message) originalLabel.append(description.firstChild);
  const shortLabel = document.createTextNode("消息内容");
  const fileHint = el("small","m-hint","发送文件请指定已有对话的会话 ID，单独一行填写 [[FILE:workspace/...]]。");
  description.prepend(shortLabel);
  description.after(fileHint);
  undo.push(()=>{
    chat.placeholder = originalHint;
    hint.remove();
    fileHint.remove();
    shortLabel.replaceWith(originalLabel);
  });
  const select = pushForm.elements.channel;
  const picker = el("div","m-picker");
  const help = el("p","muted");
  const options = Array.from(select.options).filter(option=>!option.hidden);
  function selectMode() {
    options.forEach((option,i)=>picker.children[i].setAttribute("aria-pressed",String(option.selected)));
    help.textContent = select.value === "auto" ? "留空时优先选择最近活跃的渠道。" : select.selectedOptions[0].textContent;
    hint.hidden = select.value !== "auto";
  }
  for (const option of options) {
    picker.append(action(labels[option.value] ? "仅" + labels[option.value] : "自动优选",()=>{
      select.value = option.value;
      select.dispatchEvent(new Event("change",{bubbles:true}));
    }));
  }
  const switcher = el("div","m-switcher");
  switcher.append(el("h2","","推送渠道"),picker,help);
  pushForm.prepend(switcher);
  on(select,"change",selectMode);
  selectMode();
  const counter = el("small","m-counter");
  pushForm.elements.text.after(counter);
  const length = () => { counter.textContent = pushForm.elements.text.value.length + " / 16000"; };
  length();
  on(pushForm.elements.text,"input",length);
  on(byId("push-clear"),"click",length);
  const result = new MutationObserver(length);
  result.observe(byId("push-feedback"),{ childList:true });
  undo.push(()=>{ result.disconnect(); counter.remove(); switcher.remove(); });
  return () => {
    const kind = kinds.find(ch => location.hash === "#title-" + ch);
    const next = location.hash === "#push" ? "push" : botScope || kind || "channels";
    for (const ch of kinds) if (ch !== next) setSecretMaskUI(ch,false);
    show(next,next === "push" ? "push" : "channels");
  };
});
`;
