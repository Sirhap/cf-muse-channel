export const adminStyles = `
  :root {
    color-scheme: light;
    --paper: #f3f6f7;
    --panel: #fff;
    --ink: #172f36;
    --muted: #586d77;
    --line: #dce5e8;
    --edge: #cbd8dc;
    --soft: #f5f8f9;
    --deep: #10343b;
    --accent: #04766d;
    --green: #057259;
    --warning: #984407;
    --display: "Avenir Next", "PingFang SC", "Microsoft YaHei", sans-serif;
    font: 15px/1.55 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
  }
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; background: var(--paper); color: var(--ink); }
  p, h1, h2 { margin: 0; }
  .shell { min-height: 100vh; }
  .icon { width: 1.2em; height: 1.2em; flex: none; vertical-align: -.2em; pointer-events: none; }
  .masthead { background: var(--panel); border-bottom: 1px solid var(--line); }
  .main, .masthead-inner { width: min(92%, 1260px); margin-inline: auto; }
  .masthead-inner, .brand, .account-actions, nav, nav a { display: flex; align-items: center; }
  .masthead-inner { gap: clamp(24px, 4vw, 64px); }
  .brand { gap: 10px; font: 750 22px/1.15 var(--display); letter-spacing: -.045em; white-space: nowrap; }
  .brand .icon { width: 30px; height: 30px; color: var(--accent); }
  nav { gap: 28px; }
  nav a { min-height: 68px; gap: 8px; color: var(--muted); text-decoration: none; font-size: 14px;
    font-weight: 600; border-block: 3px solid transparent; }
  nav a:hover, nav a[aria-current="page"] { color: var(--accent); }
  nav a[aria-current="page"] { border-bottom-color: currentColor; }
  .account-actions { gap: 14px; margin-left: auto; }
  .account-actions form { margin: 0; }
  .login-link, .login-prompt a, .back-link { color: var(--accent); text-underline-offset: 4px; font-weight: 600; }
  .link-btn { text-decoration: none; display: inline-flex; align-items: center; }
  fieldset { margin: 0; padding: 0; border: 0; min-width: 0; }
  fieldset:disabled { opacity: .55; }
  .login-prompt { margin-top: 14px; padding: 12px 14px; background: var(--soft); border-radius: 8px; font-size: 14px; }
  .login-page { min-height: 100svh; display: grid; place-items: center; padding: 16px; }
  .login-card { width: min(100%, 420px); background: white; padding: 30px; border-radius: 18px; overflow: hidden;
    box-shadow: 0 12px 48px #153b4614; border: 1px solid var(--line); }
  .login-brand { margin: -30px -30px 28px; padding: 38px 30px; background: var(--deep); color: white; position: relative; overflow: hidden; }
  .login-brand .icon { color: #62e3c7; }
  .login-brand .relay-lines { width: 80%; }
  .login-card h1 { font-size: 28px; }
  .login-card p { color: var(--muted); margin-top: 8px; }
  .login-card form { margin-top: 24px; }
  .login-card button { width: 100%; justify-content: center; }
  .login-card .login-error { color: var(--warning); margin-bottom: 14px; font-size: 13px; }
  .back-link { display: inline-block; margin-top: 20px; font-size: 13px; }
  .environment { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--muted); }
  .environment span { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); }
  .heading { padding: 28px 0 21px; }
  .heading-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px 20px; }
  .heading-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .heading-with-badge { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  h1, h2 { font-family: var(--display); line-height: 1.2; letter-spacing: -.02em; }
  h1 { font-size: clamp(25px, 2.4vw, 30px); }
  h2 { font-size: 18px; }
  .heading p { margin-top: 6px; color: var(--muted); font-size: 14px; }
  .panel { border: 1px solid var(--line); border-radius: 14px; background: var(--panel); box-shadow: 0 2px 4px #153b4604; }
  .metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); position: relative;
    margin-bottom: 18px; padding-block: 22px; border-radius: 15px; background: var(--deep); color: white; overflow: hidden; }
  .relay-lines { position: absolute; right: 0; bottom: 0; width: 42%; color: #70e1c8; opacity: .2; pointer-events: none; }
  .metric { position: relative; min-width: 0; padding-inline: clamp(16px, 2vw, 28px);
    border: 0; border-radius: 0; box-shadow: none; background: transparent; overflow-wrap: anywhere; }
  .metric + .metric { border-left: 1px solid #ffffff2e; }
  .metric-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 6px; }
  .metric-label { font-weight: 600; font-size: 13px; color: #c3dbdd; }
  .metric-value { display: flex; align-items: center; gap: 9px; margin: 9px 0 5px; font: 650 clamp(21px, 2vw, 26px)/1.25 var(--display); }
  .metric-time, .mono, .stat-sub { font-variant-numeric: tabular-nums; }
  .metric-note { color: #c3dbdd; font-size: 12px; }
  .muted { color: var(--muted); font-size: 13px; }
  .health-icon { border-radius: 50%; background: #66e4c8; color: var(--deep); display: grid; place-items: center; width: .82em; height: .82em; }
  .health-icon .icon { width: .6em; height: .6em; stroke-width: 3px; }
  .approval-metric-val .icon { width: .9em; height: .9em; }
  .metrics .tag, .metrics .chip { color: #d7e9eb; background: #ffffff0d; font-size: 11px; font-weight: 500; }
  .metrics .tag { white-space: normal; }
  #selected-account-badge { max-width: 60%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
  .metrics [data-tone="good"] { color: #73e6ca; }
  .metrics [data-tone="warning"] { color: #ffd193; }
  .metrics .secondary { color: white; border-color: #ffffff4a; background: #ffffff08; min-height: 26px; padding-block: 2px; }
  .metrics .secondary:hover:not(:disabled) { background: #ffffff22; color: white; }
  .metrics-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .editor, .overview { padding: 20px 22px; min-width: 0; }
  .panel-heading { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 16px; }
  .panel-heading p { margin-top: 4px; color: var(--muted); }
  form { margin-top: 14px; }
  label { display: block; margin-bottom: 5px; font-size: 13px; font-weight: 650; }
  input, textarea, select {
    display: block; width: 100%; color: var(--ink); background: white; padding: 9px 11px;
    border: 1px solid var(--edge); border-radius: 8px; font: inherit; font-size: 14px;
  }
  input, select { margin-bottom: 12px; }
  textarea { min-height: 120px; resize: vertical; line-height: 1.6; }
  .current-cookie { padding: 8px 12px; margin-bottom: 12px; background: var(--soft); border: 1px solid var(--edge); border-radius: 8px; }
  .current-cookie-bar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .current-cookie-bar label { margin: 0 auto 0 0; font-size: 12.5px; }
  #current-cookie { margin-top: 8px; min-height: 68px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow-wrap: anywhere; font-size: 12px; }
  ::placeholder { color: #877b7b; opacity: 1; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .metrics :focus-visible { outline-color: #73e6ca; }
  #hint { display: block; margin-top: 6px; font-size: 12px; color: var(--muted); }
  code { font-size: .94em; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; border-radius: 7px; padding: 6px 14px; font: inherit; font-size: 13px; font-weight: 650; cursor: pointer; transition: background .15s, border-color .15s, color .15s; white-space: nowrap; }
  .primary { background: var(--accent); color: #fff; border: 1px solid var(--accent); }
  .primary:hover:not(:disabled) { background: #055c57; border-color: #055c57; }
  .secondary { background: white; border: 1px solid var(--edge); color: var(--ink); }
  .quiet { background: transparent; border: 1px solid transparent; color: var(--muted); padding-inline: 8px; }
  .quiet:hover:not(:disabled), .secondary:hover:not(:disabled) { color: var(--ink); background: #eaf1f3; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  #feedback { display: block; font-size: 13px; white-space: pre-line; overflow-wrap: anywhere; }
  #feedback:not(:empty) { margin-top: 12px; padding: 9px 12px; border-left: 3px solid currentColor; background: var(--soft); border-radius: 6px; }
  .relay-mark { color: var(--accent); font-size: 22px; line-height: 1; }
  .channels { list-style: none; padding: 0; margin: 10px 0 0; }
  .channels li { display: grid; grid-template-columns: 28px 1fr auto; align-items: center; gap: 11px; min-height: 54px; font-weight: 650; padding: 8px 12px; }
  .channels-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 14px; }
  .channels-grid li { border: 1px solid var(--line); border-radius: 10px; background: var(--soft); padding: 12px 15px; }
  .channels .icon { width: 25px; height: 25px; }
  .tag { display: inline-flex; align-items: center; background: #edf2f4; color: #485e66; padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
  .channel-detail { display: block; font-size: 12px; font-weight: 400; color: var(--muted); margin-top: 2px; }
  .tag[data-tone="good"] { background: #e2f6ef; color: var(--green); }
  .tag[data-tone="warning"] { background: #fff1dd; color: var(--warning); }
  .tag[data-tone="accent"] { background: #e2f4f1; color: var(--accent); }
  [data-tone="good"] { color: var(--green); }
  [data-tone="warning"] { color: var(--warning); }
  .footer { border-top: 1px solid var(--line); margin: 22px 0 14px; padding: 12px 0; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 6px 12px; color: var(--muted); font-size: 12px; }
  .footer span:first-child { display: inline-flex; align-items: center; gap: 6px; }
  .metrics-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 18px; }
  .section-block { margin-bottom: 18px; }
  .chip-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 6px; background: #edf3f4; font-size: 12px; font-weight: 600; }

  /* 账号池工具栏与开关（参考 muse2api） */
  .approval-mode { padding-bottom: 18px; margin-bottom: 18px; border-bottom: 1px solid var(--edge); }
  #manual-approval-rows button + button { margin-left: 8px; color: var(--warning); }
  .pool-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px 18px; }
  .pool-title-group { min-width: 260px; flex: 1 1 395px; }
  .pool-title-group p { margin-top: 5px; color: var(--muted); }
  .pool-stats-pills { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .pool-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .strategy-picker {
    display: inline-flex; align-items: center; gap: 7px; margin: 0;
    padding: 3px 6px 3px 10px; border: 1px solid var(--edge); border-radius: 7px;
    background: white; font-size: 12px; font-weight: 650; color: var(--muted);
  }
  .strategy-picker select {
    width: auto; margin: 0; padding: 3px 6px; border: 0; background: transparent;
    font-size: 12.5px; font-weight: 650; color: var(--ink); cursor: pointer;
  }
  .strategy-picker:focus-within { outline: 2px solid var(--accent); outline-offset: 1px; }

  .table-wrap { overflow-x: auto; margin-top: 18px; border-top: 1px solid var(--line); }
  .data-table { width: 100%; border-collapse: collapse; font-size: 13.5px; text-align: left; }
  .data-table th, .data-table td { padding: 12px 14px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  .data-table th { background: var(--soft); color: var(--muted); font-weight: 650; font-size: 12px; white-space: nowrap; }
  .data-table tr:last-child td { border-bottom: 0; }
  .data-table tr[data-enabled="false"] { background: var(--soft); opacity: .85; }
  .data-table .col-toggle { width: 68px; text-align: center; }
  #accounts-panel td:first-child { text-align: center; }
  .data-table .col-actions { text-align: right; }
  .data-table td:last-child .actions { justify-content: flex-end; }
  .account-cell-title { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .account-cell-sub { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 4px; font-size: 11.5px; color: var(--muted); }
  .account-id-pill { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .rename-btn { min-height: 22px; padding: 0 5px; font-size: 11px; color: var(--muted); border-radius: 4px; }
  .rename-btn:hover { background: #eaf1f3; color: var(--ink); }
  .stat-sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; }
  .cooldown-btn { border: 0; background: #fff1dd; color: var(--warning); padding: 2px 9px; border-radius: 999px; font-size: 12px; font-weight: 600; min-height: 24px; cursor: pointer; }
  .cooldown-btn:hover { background: #ead2c3; }

  /* 开关 Switch */
  .switch { position: relative; display: inline-block; width: 40px; height: 22px; margin: 0; vertical-align: middle; cursor: pointer; }
  .switch input { opacity: 0; width: 0; height: 0; position: absolute; margin: 0; }
  .switch-slider {
    position: absolute; inset: 0; border-radius: 999px; background: #acbdc4;
    transition: background .18s;
  }
  .switch-slider::before {
    content: ""; position: absolute; left: 3px; top: 3px; width: 16px; height: 16px;
    border-radius: 50%; background: white; box-shadow: 0 1px 3px rgba(0, 0, 0, .2);
    transition: transform .18s;
  }
  .switch input:checked + .switch-slider { background: var(--accent); }
  .switch input:checked + .switch-slider::before { transform: translateX(18px); }
  .switch input:disabled + .switch-slider { opacity: .45; cursor: not-allowed; }
  .switch input:focus-visible + .switch-slider { outline: 2px solid var(--accent); outline-offset: 2px; }

  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .btn-sm { min-height: 30px; padding: 4px 10px; font-size: 12px; border-radius: 6px; }
  .btn-danger-quiet:hover:not(:disabled) { color: #b42318; background: #fbeae8; }
  .status-banner { margin-top: 12px; padding: 10px 12px; border-radius: 8px; background: var(--soft); font-size: 13px; white-space: pre-wrap; overflow-wrap: anywhere; }
  .inline-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .secret-field { position: relative; display: flex; align-items: center; margin-bottom: 12px; }
  .secret-field input { margin-bottom: 0; padding-right: 44px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .secret-eye-btn {
    position: absolute; right: 6px; top: 50%; transform: translateY(-50%);
    min-height: 28px; width: 32px; padding: 0; border-radius: 6px;
    background: transparent; border: 1px solid transparent; color: var(--muted);
  }
  .secret-eye-btn:hover:not(:disabled) { background: #eaf1f3; color: var(--ink); }
  .secret-eye-btn .icon { width: 1.15em; height: 1.15em; }
  .modal-toggles-row { display: flex; flex-wrap: wrap; gap: 8px 20px; }
  label.toggle { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; margin: 2px 0 4px; font-weight: 600; }
  label.toggle input[type="checkbox"] { width: 16px; height: 16px; margin: 0; accent-color: var(--accent); }
  details.config-details { margin-top: 12px; border-top: 1px dashed var(--line); padding-top: 12px; }
  details.config-details > summary { cursor: pointer; font-weight: 650; font-size: 14px; color: var(--accent); user-select: none; }

  /* 弹窗（更换 Cookie / 新增账号 / 批量导入 + 左右分栏同时预览） */
  .modal-backdrop {
    position: fixed; inset: 0; z-index: 100; display: grid; place-items: center;
    padding: 20px; background: rgba(28, 17, 26, .52); backdrop-filter: blur(3px);
  }
  .modal-dialog {
    width: min(100%, 960px); max-height: calc(100vh - 40px); overflow-y: auto;
    padding: 22px 24px; border-radius: 14px; background: var(--panel);
    box-shadow: 0 24px 64px rgba(20, 10, 18, .32); border: 1px solid var(--line);
  }
  .modal-header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding-bottom: 14px; border-bottom: 1px solid var(--line);
  }
  .modal-close { font-size: 13px; }
  .gadget-dialog { margin: auto; width: min(560px, calc(100% - 24px)); }
  .gadget-dialog::backdrop { background: rgb(32 26 28 / 45%); }
  .gadget-dialog textarea { min-height: 92px; margin-bottom: 10px; }
  .modal-account-fields {
    padding: 12px 14px; margin-bottom: 12px; border-radius: 10px;
    background: var(--soft); border: 1px solid var(--line);
  }
  .modal-split-grid {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.12fr);
    gap: 16px; align-items: stretch;
  }
  .modal-input-pane, .modal-preview-pane {
    display: flex; flex-direction: column; min-width: 0;
  }
  .modal-input-pane textarea {
    flex: 1; min-height: 250px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12.5px; line-height: 1.55;
  }
  .cookie-label-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; margin-bottom: 7px; min-height: 30px; }
  .cookie-label-bar label { margin-bottom: 0; }
  .cookie-quick-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .cookie-preview-card {
    flex: 1; display: flex; flex-direction: column; min-height: 250px;
    border: 1px solid #c8e4dd; border-radius: 10px;
    background: linear-gradient(180deg, #f1faf7 0%, #f7fbfa 100%);
    padding: 12px 14px;
  }
  .cookie-preview-card[data-empty="true"] {
    border-style: dashed; border-color: var(--edge);
    background: var(--soft); justify-content: center; align-items: center; text-align: center;
  }
  .cookie-preview-empty { max-width: 350px; color: var(--muted); padding: 18px 10px; }
  .cookie-preview-empty strong { display: block; color: var(--ink); font-size: 14px; margin-bottom: 6px; }
  .cookie-preview-empty p { font-size: 12.5px; line-height: 1.55; }
  .cookie-preview-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; padding-bottom: 9px; border-bottom: 1px dashed #cdd6c4; }
  .cookie-preview-title { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 650; color: var(--ink); }
  .cookie-preview-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 9px; }
  .cookie-meta-chip {
    display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px;
    background: #e1edee; color: var(--ink); font-size: 11.5px; font-weight: 600;
  }
  .cookie-meta-chip code { color: var(--ink); }
  .cookie-preview-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
    gap: 7px; margin-top: 9px; max-height: 215px; overflow-y: auto; padding-right: 2px;
  }
  .cookie-item-pill {
    background: white; border: 1px solid var(--line); border-radius: 8px; padding: 7px 9px;
    display: flex; flex-direction: column; gap: 3px; min-width: 0;
  }
  .cookie-item-top { display: flex; align-items: center; justify-content: space-between; gap: 5px; }
  .cookie-item-name { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 700; color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cookie-item-badges { display: inline-flex; align-items: center; gap: 3px; flex: none; }
  .cookie-badge { font-size: 9.5px; font-weight: 650; padding: 1px 5px; border-radius: 4px; background: var(--soft); color: var(--muted); }
  .cookie-badge.httponly { background: #e2f6ef; color: var(--green); }
  .cookie-badge.secure { background: #e5ebf3; color: #2b4c7e; }
  .cookie-item-val { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--muted); display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .cookie-item-val span:first-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cookie-item-len { font-size: 10px; color: #8c7f82; flex: none; }
  .batch-preview-list { display: flex; flex-direction: column; gap: 7px; margin-top: 9px; max-height: 230px; overflow-y: auto; }
  .batch-preview-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: 8px; background: white; border: 1px solid var(--line); font-size: 12.5px; }
  .modal-footer {
    display: flex; align-items: center; justify-content: flex-end; gap: 10px;
    margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--line);
  }

  .account-channel-options { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .7rem; margin-top: .5rem; font-size: .82rem; }
  .account-channel-title { color: var(--muted); font-weight: 600; }
  .account-channel-options label { display: inline-flex; align-items: center; gap: .26rem; white-space: nowrap; margin: 0; }
  .account-channel-options input[type="checkbox"] { width: 14px; height: 14px; margin: 0; accent-color: var(--accent); }
  .account-channel-options .account-channel-save { min-height: 26px; padding-block: 2px; }
  .grid-2.single-editor { grid-template-columns: minmax(0, 1fr); }
  .status-banner:not([hidden]) { display: block; }
  .status-banner[data-tone="good"] { background: #e4f7f0; }
  .status-banner[data-tone="warning"] { background: #fff3df; }
  #gadget-probe { margin-top: 12px; color: var(--accent); }
  .channels-grid .icon { color: var(--accent); }
  .channels-grid li + li .icon { color: #3261aa; }
  .pool-controls, .strategy-picker, .strategy-picker select { min-width: 0; max-width: 100%; }
  .strategy-picker select { text-overflow: ellipsis; }
  .strategy-picker span { flex: none; }
  .account-cell-title, .account-cell-sub, .channel-detail, .tag, .chip { overflow-wrap: anywhere; }
  .account-cell-title strong { font-size: 15px; }
  .data-table .col-actions { width: 32%; }
  .data-table td, .data-table th { padding-inline: 10px; }
  .col-actions .btn-sm { padding-inline: 8px; }
  .col-actions .primary { background: #e7f6f3; color: var(--accent); border-color: #cbe9e5; }
  .col-actions .primary:hover:not(:disabled) { background: #d6efeb; border-color: var(--accent); }
  .btn-danger-quiet { color: #ae382e; }
  button:active:not(:disabled) { transform: translateY(1px); }
  @media (max-width: 1050px) {
    .main, .masthead-inner { width: 95%; }
    .editor, .overview { padding: 16px; }
    .metrics-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); row-gap: 22px; }
    .metrics-4 .metric:nth-of-type(3) { border-left: 0; }
    .data-table .col-actions { width: 25%; }
  }
  @media (max-width: 880px) {
    .grid-2, .inline-fields, .modal-split-grid, .channels-grid { grid-template-columns: minmax(0, 1fr); }
    .masthead-inner { gap: 16px; }
    nav { gap: 14px; }
    .account-actions { gap: 6px; }
    .pool-title-group { flex-basis: 100%; }
    #accounts-panel .table-wrap, #manual-approval-table { overflow: visible; }
    #accounts-panel :is(table, tbody, td), #manual-approval-table :is(table, tbody, td) { display: block; }
    :is(#accounts-panel, #manual-approval-table) thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
    :is(#accounts-panel, #manual-approval-table) tr { display: grid; grid-template-columns: minmax(0, 1fr) auto;
      align-items: center; gap: 10px; padding: 16px 0; border-bottom: 1px solid var(--line); }
    :is(#accounts-panel, #manual-approval-table) tr:last-child { padding-bottom: 0; border-bottom: 0; }
    :is(#accounts-panel, #manual-approval-table) td { padding: 0; border: 0; overflow-wrap: anywhere; }
    #accounts-panel td:first-child:not([colspan]) { grid-area: 1 / 2; align-self: start; }
    #accounts-panel td:nth-child(2) { grid-area: 1 / 1; }
    #accounts-panel td:nth-child(3) { grid-area: 2 / 1; }
    #accounts-panel td:nth-child(4) { grid-area: 2 / 2; text-align: right; }
    #accounts-panel td.col-actions, #accounts-panel td[colspan], #manual-approval-table td:first-child { width: auto; grid-column: 1 / -1; }
    #accounts-panel td .actions { justify-content: flex-start; }
    .btn-sm, .actions button { min-height: 36px; }
    .strategy-picker { min-height: 36px; }
  }
  @media (max-width: 720px) {
    .main, .masthead-inner { width: calc(100% - 28px); }
    .masthead-inner { flex-wrap: wrap; padding-top: 10px; gap: 4px; }
    .brand { font-size: 18px; gap: 6px; }
    .brand .icon { width: 24px; height: 24px; }
    nav { order: 3; width: 100%; gap: 26px; }
    nav a { min-height: 42px; font-size: 13px; }
    .heading { padding-block: 18px; }
    .heading p { font-size: 13px; }
    .metrics { grid-template-columns: minmax(0, 1fr); gap: 0; padding: 0 16px; margin-bottom: 14px; }
    .metric { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px 8px; align-items: center; padding: 14px 0; }
    .metric + .metric { border-left: 0; border-top: 1px solid #ffffff26; }
    .metric-top { justify-content: flex-start; }
    .metric-value { margin: 0; font-size: 18px; }
    .metric-note, .metric .chip-row { grid-column: 1 / -1; margin: 0; }
    .metric .chip-row { gap: 3px; }
    .metric .chip { padding: 2px 5px; }
    .relay-lines { width: 80%; }
    .modal-dialog { padding: 16px; max-height: calc(100dvh - 24px); }
    .modal-backdrop { padding: 10px; }
    .modal-footer { flex-wrap: wrap; position: sticky; bottom: -16px; background: white; padding-block: 10px 16px; }
    .modal-input-pane textarea { min-height: 160px; }
    .cookie-preview-card { min-height: 150px; }
    .footer { margin-top: 16px; }
    .pool-title-group { min-width: 0; }
    .strategy-picker { width: 100%; justify-content: space-between; }
    #accounts-panel td:nth-child(3) .tag { white-space: normal; }
    .channels li { grid-template-columns: 24px minmax(0, 1fr) auto; gap: 8px; padding-inline: 10px; }
    .btn-sm, .actions button, .quiet, .secondary, .primary { min-height: 38px; }
    input, textarea, select { font-size: 16px; }
    .data-table .btn-sm { padding-inline: 7px; }
    .rename-btn { min-height: 28px; }
    .metrics .secondary { min-height: 32px; }
    .overview, .editor { padding: 15px; }
  }
  @media (max-width: 540px) {
    #accounts-panel td:nth-child(4) { grid-area: auto / 1 / auto / -1; display: flex; flex-wrap: wrap; gap: 5px; text-align: left; }
    .metrics .metric-top .tag { max-width: 100%; }
    .account-actions .quiet { padding-inline: 4px; }
  }
  @media (prefers-reduced-motion: reduce) {
    *, *::before, *::after { transition: none !important; }
  }
`;
