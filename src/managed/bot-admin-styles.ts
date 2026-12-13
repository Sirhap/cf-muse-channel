export const botAdminStyles = `
  .bot-scope-hidden { display: none !important; }
  .bot-directory { margin-bottom: 18px; background: linear-gradient(135deg,#fffaf4 0%,var(--panel) 52%,#f2ebe5 100%); }
  .bot-directory__eyebrow { display: block; margin-bottom: 6px; color: #825447; font-size: 10px; font-weight: 750; letter-spacing: .19em; }
  .bot-directory__intro { color: var(--muted); font-size: 13px; }
  .bot-platforms { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 14px; margin-top: 16px; }
  .bot-platform { --accent-ink: #2d6042; --accent-bg: #e5f0df; border: 1px solid #ddd1c7; border-radius: 13px; padding: 15px; background: #fffdf9; min-width: 0; }
  .bot-platform--wecom { --accent-ink: #365584; --accent-bg: #e5edf9; }
  .bot-platform__header { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
  .bot-platform__heading { margin: 0; display: flex; align-items: center; gap: 9px; color: var(--ink); font-size: 15px; font-weight: 750; }
  .bot-platform__glyph { display: grid; place-items: center; width: 33px; height: 33px; border-radius: 10px; background: var(--accent-bg); color: var(--accent-ink); }
  .bot-platform__glyph .icon { width: 20px; height: 20px; }
  .bot-platform__add { padding: 6px 11px; border: 1px solid transparent; color: var(--accent-ink); background: var(--accent-bg); border-radius: 7px; }
  .bot-platform__add:hover { border-color: var(--accent-ink); }
  .bot-platform__list { display: flex; flex-direction: column; gap: 6px; padding: 0; margin: 0; list-style: none; }
  .bot-platform__row { display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 8px; padding: 8px 10px;
    border: 1px solid #e6ded6; border-radius: 8px; background: #faf7f2; text-decoration: none; color: var(--ink); }
  .bot-platform__row:hover { background: var(--accent-bg); border-color: var(--accent-ink); }
  .bot-platform__row:focus-visible, .bot-platform__add:focus-visible { outline: 2px solid var(--accent-ink); outline-offset: 3px; }
  .bot-platform__name { min-width: 0; overflow-wrap: anywhere; font-size: 13px; font-weight: 680; }
  .bot-platform__route { display: flex; align-items: center; gap: 7px; color: var(--accent-ink); font-size: 11px; font-weight: 700; white-space: nowrap; }
  .bot-platform__type { background: var(--accent-bg); color: var(--accent-ink); border-radius: 999px; padding: 2px 7px; }
  .bot-platform__empty { color: var(--muted); font-size: 12px; padding: 3px 0 0; }
  .stored-secret-preview { display:block; padding:7px 9px; margin:4px 0 9px; border:1px solid var(--line);
    border-radius:7px; background:#f1ebe2; color:var(--ink); white-space:pre-wrap; overflow-wrap:anywhere; user-select:all; }
  .managed-reveal form { display: grid; gap: 2px; }
  .managed-reveal > summary { font-size: 13px; font-weight: 650; }
  @media (max-width: 680px) { .bot-platforms { grid-template-columns: 1fr; } .bot-directory { padding: 16px; } }
`;
