/** Mobile account cards delegate mutations to the same controls as the desktop table. */
export const mobileAccounts = String.raw`
if (signedIn) mobileConsole(byId("accounts-shell"), ({ root, main, page, el, action, row, glyph, heading, hero, sheet, show, move, undo }) => {
  const accounts = page("accounts");
  const approvals = page("approvals");
  const summary = hero();
  const total = el("strong","m-number","—");
  const enabled = el("span","","加载账号中");
  const attention = el("span","m-alert");
  const left = el("div"), right = el("div","m-right");
  left.append(el("span","","可用账号"),total);
  right.append(enabled,attention);
  const line = el("div","m-line");
  line.append(left,right);
  summary.append(line);
  const renewal = el("div","m-renewal");
  renewal.append("最近续期 ");
  move(byId("renewal-time"),renewal);
  move(byId("renewal-note"),renewal);
  summary.append(renewal);
  const title = el("div","m-line m-section");
  title.append(el("h2","","全部账号"),action("批量导入",()=>byId("open-batch-import").click()));
  accounts.append(heading("账号池",action("＋ 新增账号",()=>byId("open-add-account").click())),summary,title);
  const cards = el("div","m-stack");
  const tools = el("div","m-card m-tools");
  move(byId("pool-strategy").closest("label"),tools);
  move(byId("renew-all-btn"),tools);
  tools.append(el("small","","每日自动续期 · 北京时间 04:54"));
  accounts.append(cards,tools);
  move(main.querySelector('[aria-labelledby="channels-title"]'),accounts);
  const notice = el("div","m-feedback");
  move(byId("feedback"),notice);
  move(byId("account-feedback"),notice);
  root.append(notice);
  const polling = heading("网络审批");
  move(byId("poll-approvals"),polling);
  const policy = hero();
  policy.append(el("span","","自动审批"));
  for (const id of ["approval-state","approval-note","approval-stats"]) move(byId(id),policy);
  approvals.append(polling,policy);
  move(main.querySelector('[aria-labelledby="manual-approvals-title"]'),approvals);

  function openActions(acc, controls) {
    const panel = sheet(acc.label);
    const stats = el("p","muted",acc.id + " · " + controls.stats);
    const list = el("div","m-card");
    function trigger(button) {
      return () => { panel.close(); button.click(); };
    }
    list.append(row(controls.cookie.textContent,"key",trigger(controls.cookie),
      hasTime(acc.last_verified_at) ? "验证 " + clock.format(acc.last_verified_at) : "未验证"));
    if (hasTime(acc.gadget_verified_at)) {
      list.append(row("Gadget 独立测试","pulse",()=>{
        panel.close();
        openGadgetDialog(acc);
        byId("gadget-probe").click();
      },"已配置"));
    }
    list.append(row(controls.gadget.textContent,"device",trigger(controls.gadget),
      acc.gadget_refresh_error ? "续期异常" : acc.gadget_refreshed_at ? "已续期" : ""));
    if (controls.renew && acc.needs_login) list.append(row("续期","pulse",trigger(controls.renew)));
    const assignment = accountChannelControl(acc);
    assignment.classList.add("m-card");
    assignment.querySelector("button").addEventListener("click",()=>panel.close());
    const secondary = el("div","m-card");
    secondary.append(row("重命名账号","edit",trigger(controls.rename)));
    if (controls.prefer) secondary.append(row("设为首选","check",trigger(controls.prefer)));
    if (controls.remove) {
      const remove = action("删除副账号",trigger(controls.remove),"m-row btn-danger-quiet");
      secondary.append(remove);
    }
    panel.append(stats);
    if (controls.detail) panel.append(el("p","muted",controls.detail));
    panel.append(list,el("h3","","可用渠道"),assignment,el("p","muted","渠道分配仅影响新会话。"),secondary,
      action("完成",()=>panel.close(),"primary m-wide"));
  }

  mobileAccountView = {
    error() {
      if (!accountList.length) cards.replaceChildren(el("p","muted","账号读取失败，请点击顶部刷新重试。"));
    },
    start() {
      cards.replaceChildren();
      if (!accountList.length) cards.append(el("p","muted","暂无账号数据"));
      if (!poolStats) return;
      total.textContent = poolStats.healthy + " / " + poolStats.total;
      enabled.textContent = "已开启 " + poolStats.enabled + " 个";
      attention.textContent = [poolStats.needs_login && (poolStats.needs_login + " 个需重新登录"),
        poolStats.cooling && (poolStats.cooling + " 个冷却中")].filter(Boolean).join(" · ");
    },
    add(acc, controls) {
      const card = el("article","m-card m-account");
      if (acc.needs_login && acc.enabled) card.classList.add("m-attention");
      const top = el("div","m-line");
      const avatar = glyph("accounts");
      const name = el("div","m-name");
      const title = el("strong","",acc.label);
      if (acc.is_default) title.append(el("small","tag","首选"));
      name.append(title,el("small","",acc.id));
      top.append(avatar,name,controls.toggle);
      const status = el("div","m-line m-status");
      const selected = acc.managed_channels || ["weixin","wecom"];
      const tags = accountChannelChoices.filter(([value])=>selected.includes(value)).map(([,text])=>text);
      if (hasTime(acc.gadget_verified_at)) tags.push(acc.gadget_refresh_error ? "Gadget 续期异常" : "Gadget 已配置");
      status.append(controls.health,el("small","",tags.join(" · ") || "未分配渠道"));
      const actions = el("div","m-quick");
      const quick = (button) => action(button.textContent,()=>button.click());
      if (acc.deleting && controls.remove) {
        actions.append(quick(controls.remove));
        card.append(top, status, actions);
        cards.append(card);
        return;
      }
      if (!controls.probe || acc.needs_login) actions.append(quick(controls.cookie));
      if (controls.probe) actions.append(quick(controls.probe));
      if (controls.renew && !acc.needs_login) actions.append(quick(controls.renew));
      actions.append(action("更多",()=>openActions(acc,controls)));
      card.append(top,status,actions);
      actions.lastElementChild.setAttribute("aria-label",acc.label + " 更多操作");
      cards.append(card);
    }
  };
  undo.push(()=>{ mobileAccountView = null; renderAccountsTable(); });
  if (accountList.length) renderAccountsTable();
  else cards.append(el("p","muted","正在读取账号池…"));
  return () => show(location.hash === "#approvals" ? "approvals" : "accounts");
});
`;
