/** Only mounted on authenticated pages. All desktop style rules remain untouched. */
export const mobileStyles = `
@media (max-width: 720px) {
  body.mobile-console { background: #f2f6f6; }
  .mobile-console .masthead, .mobile-console .main > :not(#cookie-modal, #gadget-dialog) { display: none; }
  .mobile-console:has(dialog[open], #cookie-modal:not([hidden])) { overflow: hidden; }
  .m-console { --safe: env(safe-area-inset-bottom, 0px); width: min(100%, 560px); margin: auto;
    padding: 0 16px calc(94px + var(--safe)); overflow-wrap: anywhere; }
  .m-console button, .m-console a { -webkit-tap-highlight-color: transparent; touch-action: manipulation; }
  .m-console button { min-height: 44px; font-size: 14px; }
  .m-console a { color: var(--accent); text-decoration: none; font-weight: 600; }
  .m-console small { font-size: 12px; color: var(--muted); }
  .m-console .m-action, .m-console .m-row, .m-console .m-channel-open, .m-console .m-close {
    background: none; border: 0; padding: 0; color: var(--accent); }
  .m-console :is(.m-row,.m-action,.m-channel-open):active { background: #e2f4f0; }
  .m-icon { display: inline-grid; width: 22px; height: 22px; place-items: center; flex: none; color: var(--accent); }
  .m-icon svg { width: 100%; height: 100%; }
  .m-bar, .m-line, .m-row, .m-channel-open { display: flex; align-items: center; gap: 10px; }
  .m-bar { min-height: 60px; gap: 6px; }
  .m-bar .brand { font-size: 17px; margin-right: 4px; }
  .m-bar .environment { margin-right: auto; white-space: nowrap; }
  .m-bar button { width: 42px; color: var(--ink) !important; }
  .m-bar .icon { font-size: 18px; }
  .m-bar button:last-child { font-size: 13px; letter-spacing: 2px; }
  .m-line { justify-content: space-between; }
  .m-heading { margin: 0 3px 12px; min-height: 44px; }
  .m-heading h1 { font-size: 27px; }
  .m-heading :is(#poll-approvals,#push-clear) { border: 0; background: transparent; color: var(--accent); padding: 0; }
  .m-section { display: flex; align-items: center; margin: 17px 3px 10px; min-height: 34px; }
  .m-hero { background: linear-gradient(102deg,#10353d,#065a55); padding: 16px 19px; color: #c5e6df;
    border-radius: 20px; position: relative; overflow: hidden; font-size: 13px; font-weight: 500; }
  .m-hero > :not(svg) { position: relative; }
  .m-hero .relay-lines { width: 72%; opacity: .26; }
  .m-hero .m-number, .m-hero #approval-state { display: block; color: white; font: 650 30px/1.25 var(--display); }
  .m-hero #approval-state { font-size: 24px; margin: 5px 0; }
  .m-hero :is(.metric-note,small) { color: #cae6e2; font-size: 12px; }
  .m-hero .chip { background: #ffffff15; color: white; }
  .m-hero [data-tone="good"], .m-hero #approval-state[data-tone="good"] { color: #91f6d5; }
  .m-hero [data-tone="warning"], .m-hero #approval-state[data-tone="warning"], .m-alert { color: #ffdda0; }
  .m-right { display: grid; gap: 4px; text-align: right; }
  .m-renewal { margin-top: 9px; font-size: 12px; }
  .m-renewal > * { display: inline; min-height: 0; font: inherit; margin: 0 5px 0 0; }
  .m-renewal #renewal-note { display: block; }
  .m-hero > .m-icon { position: absolute; right: 23px; top: 22px; padding: 7px; border-radius: 50%; background: #aef7d9; width: 38px; height: 38px; }
  .m-totals { display: flex; gap: 15px; margin-top: 12px; padding-top: 9px; border-top: 1px solid #ffffff40; }
  .m-totals > div { flex: 1; }
  .m-totals small { display: block; font-size: 11px; }
  .m-totals :is(.metric-value,span) { margin: 2px 0 0; font: 600 14px/1.35 var(--display); color: white; }
  .m-nav { position: fixed; z-index: 30; bottom: 0; inset-inline: 0; background: white; display: flex;
    padding: 6px max(5px, (100vw - 560px) / 2) calc(7px + var(--safe)); border-top: 1px solid var(--line); }
  .m-nav a { display: grid; justify-items: center; gap: 1px; flex: 1; color: var(--muted); font-size: 12px; }
  .m-nav a .m-icon { color: inherit; width: 50px; height: 29px; border-radius: 16px; }
  .m-nav svg { width: 22px; height: 22px; }
  .m-nav a[aria-current] { color: var(--accent); }
  .m-nav a[aria-current] .m-icon { background: #ddf5ed; }
  .m-card { background: white; border-radius: 18px; box-shadow: 0 1px 1px #113c4512; padding: 0 16px; }
  .m-stack { display: flex; flex-direction: column; gap: 12px; }
  .m-attention { order: -1; }
  .m-name { flex: 1; text-align: left; min-width: 0; white-space: normal; color: var(--ink); }
  .m-name strong { font-size: 16px; }
  .m-name small:not(.tag) { display: block; font-weight: 400; }
  .m-name .tag { margin-left: 8px; color: var(--accent); background: #def6ee; font-size: 11px; }
  .m-account { padding-top: 15px; }
  .m-account .switch { flex: none; }
  .m-account .switch::before { content: ""; position: absolute; inset: -10px -2px; }
  .m-account .m-icon, .m-logo { width: 38px; height: 38px; padding: 8px; border-radius: 12px; background: #e1f5ee; }
  .m-attention .m-icon { background: #fff1dc; color: var(--warning); }
  .m-status { padding: 10px 0; font-size: 12px; gap: 4px; flex-wrap: wrap; }
  .m-status .tag { padding: 0; background: transparent; white-space: normal; }
  .m-quick { display: flex; border-top: 1px solid var(--line); padding: 3px 0; }
  .m-quick button { flex: 1; position: relative; }
  .m-quick button + button::before { content: ""; position: absolute; height: 16px; width: 1px; left: 0; background: var(--line); }
  .m-tools { margin: 16px 0; padding-block: 8px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; }
  .m-tools .strategy-picker { border: 0; padding: 0; min-height: 44px; font-size: 14px; color: var(--ink); }
  .m-tools select { font-size: 13px; }
  .m-tools button { background: none; color: var(--accent); padding: 0; border: 0; }
  .m-feedback { position: sticky; bottom: calc(68px + var(--safe)); z-index: 2; border-radius: 12px; background: white; }
  .m-feedback > :not(:empty) { display: block; max-height: 22vh; overflow: auto; }
  .m-sheet { margin: auto auto 0; width: min(100%,560px); max-width: 100%; border: 0; border-radius: 26px 26px 0 0;
    background: var(--paper); color: var(--ink); padding: 12px 16px calc(18px + var(--safe)); max-height: 92dvh; }
  .m-sheet[open] { display: grid; gap: 12px; }
  .m-sheet::before { content: ""; margin: auto; width: 46px; height: 5px; border-radius: 4px; background: #b9c9cb; }
  .m-sheet::backdrop { background: #071d2573; }
  .install-intro { display: flex; align-items: center; gap: 14px; padding: 14px; background: white; border-radius: 16px; }
  .install-intro img { width: 56px; height: 56px; border-radius: 13px; }
  .install-intro strong { font: 700 18px/1.4 var(--display); }
  .install-intro p { margin-top: 3px; }
  .install-choices { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .install-steps { list-style: none; margin: 0; padding: 0; counter-reset: install; }
  .install-steps li { display: flex; align-items: flex-start; gap: 12px; padding: 10px 0; font-size: 14px; }
  .install-steps li .m-icon { margin-left: auto; }
  .install-steps li::before { counter-increment: install; content: counter(install); flex: none;
    background: #d8f0e9; color: var(--accent); text-align: center; font-weight: 700; width: 24px; line-height: 24px; border-radius: 50%; }
  .m-sheet h2 { font-size: 22px; }
  .m-sheet h3 { margin: 4px 0 0; font-size: 17px; }
  .m-sheet button.m-close { font-size: 24px; width: 44px; color: var(--muted); }
  .m-sheet .account-channel-options { margin: 0; padding-block: 9px; }
  .m-sheet .account-channel-title { display: none; }
  .m-sheet .account-channel-save { margin-left: auto; color: var(--accent); }
  .m-sheet .account-channel-options input { width: 20px; height: 20px; }
  .m-sheet .account-channel-options label { min-height: 42px; font-size: 15px; }
  .m-console .m-row, .m-group summary { width: 100%; min-height: 54px; font-size: 15px; color: var(--ink); justify-content: start; }
  .m-row small { margin-left: auto; white-space: normal; text-align: right; }
  .m-row + .m-row, .m-group + .m-row, .m-group + .m-group, .m-row + .m-group { border-top: 1px solid var(--line); }
  .m-console .btn-danger-quiet { color: #a73324; padding-left: 32px; }
  .m-wide, .m-sheet form button, .m-page .actions .primary { width: 100%; border-radius: 13px; }
  .m-group summary { justify-content: start; cursor: pointer; font-weight: 600; list-style: none; }
  .m-group summary::-webkit-details-marker { display: none; }
  .m-group summary .m-icon:last-child, .m-row .m-icon:last-child, .m-channel-open > .m-icon { color: #758c97; width: 16px; }
  .m-group summary .m-icon:last-child { margin-left: auto; }
  .m-group[open] summary .m-icon:last-child { transform: rotate(90deg); }
  .m-group[open] { padding-bottom: 12px; }
  .m-group[open] > :not(summary) { margin-block: 8px; }
  .m-channel { margin-bottom: 12px; }
  .m-console .m-channel-open { justify-content: flex-start; padding: 14px 0; width: 100%; gap: 10px; }
  .m-logo { display: grid; place-items: center; flex: none; color: white; }
  .m-logo .icon { width: 23px; height: 23px; }
  .m-wx { background: #119b62; }
  .m-wc { background: #326ad1; }
  .m-channel > .m-line { border-top: 1px solid var(--line); min-height: 44px; }
  .m-channel .m-line a { font-size: 13px; line-height: 44px; }
  .m-channel li:not([data-additional-bot]) { display: none; }
  .m-channel li[data-additional-bot] { padding-bottom: 10px; }
  .m-back { display: inline-flex; align-items: center; min-height: 44px; }
  .m-identity { padding-block: 12px; margin-bottom: 10px; }
  .m-identity .m-line button { margin-left: auto; }
  .m-identity p { margin-top: 8px; }
  .m-scope-tools { margin-top: 18px; }
  .m-scope-tools > summary { padding: 12px 0; }
  .m-page [data-channel] > .actions { position: sticky; bottom: calc(66px + var(--safe)); padding: 10px 0; background: var(--paper); }
  .m-page [data-channel] > .toggle { padding-block: 12px; }
  .m-page :is(input, textarea, select) { scroll-margin-block: 100px; }
  .m-page textarea { min-height: 100px; }
  .m-page [aria-labelledby="manual-approvals-title"] { padding: 0; border: 0; background: none; box-shadow: none; margin-top: 24px; }
  .m-approvals .pool-controls { width: 100%; display: grid; grid-template-columns: minmax(0,1fr) auto; }
  .m-approvals .strategy-picker { background: white; min-height: 44px; border: 0; }
  .m-approvals .strategy-picker span { display: none; }
  .m-approvals .strategy-picker select { width: 100%; }
  #manual-approvals-load { background: var(--accent); border-color: var(--accent); color: white; }
  .m-approvals .table-wrap { border: 0; }
  .m-approvals #manual-approval-rows tr { padding: 16px; margin-bottom: 12px; border-radius: 16px; background: white; }
  .m-approvals td:first-child { font-size: 15px; font-weight: 600; border-bottom: 1px solid var(--line); padding-bottom: 10px; }
  .m-approvals td:nth-child(2) { color: var(--warning); font-size: 12px; }
  .m-approvals td:nth-child(2)::before { content: "到期 "; }
  .m-approvals td button { color: var(--accent); background: #e1f5ee; border-color: transparent; }
  .m-approvals [role=status]:not(:empty) { margin-top: 14px; }
  .m-group .grid-2 .overview { padding: 10px; box-shadow: none; }
  .m-group .table-wrap, .m-group .data-table, .m-group tbody { display: block; overflow: visible; }
  .m-group thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .m-group tr { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 10px 0; }
  .m-group tr + tr { border-top: 1px solid var(--line); }
  .m-group .data-table td { border: 0; padding: 0; font-size: 12px; }
  .m-group td:nth-child(4) { order: 1; width: 100%; }
  .m-group td:nth-child(5) { margin-left: auto; }
  .m-group #recent-deliveries-body td:nth-child(2)::before { content: "任务 "; }
  .m-group .overview h2 { font-size: 15px; }
  .m-push .m-hint { display: block; margin-top: 5px; font-weight: 400; }
  .m-push .inline-fields > label:first-child { display: none; }
  .m-picker { display: flex; background: #e0eaea; border-radius: 14px; padding: 4px; margin: 12px 0 8px; }
  .m-picker button { flex: 1; color: var(--muted); }
  .m-picker [aria-pressed=true] { background: white; color: var(--accent); border-radius: 10px; }
  .m-push form > label, .m-push .inline-fields label { font-size: 15px; margin-top: 22px; }
  .m-push input, .m-push textarea { margin-top: 10px; border: 0; border-radius: 14px; padding: 15px; }
  .m-push textarea { min-height: 21dvh; }
  .m-counter { display: block; text-align: right; font-weight: 400; }
  .m-push .actions { position: sticky; bottom: calc(68px + var(--safe)); background: var(--paper); padding-block: 14px; }
  .m-push .actions::before { content: "仅发送给已授权的白名单会话"; font-size: 13px; width: 100%; text-align: center; color: var(--muted); }
  @media (max-width: 365px) {
    .m-console { padding-inline: 11px; }
    .m-bar { gap: 2px; }
    .m-card { padding-inline: 11px; }
    .m-bar button { width: 35px; }
    .m-quick button { font-size: 13px; }
  }
}
`;
