import { installScript } from "./admin-install";
/** Shared mobile navigation. The desktop DOM stays in place until the breakpoint matches. */
export const mobileConsole = String.raw`
${installScript}
const install = homeScreenInstall();

// Both routes are authenticated with the same session. Only mount each controller once.
function startConsole(startAccounts, startManaged) {
  const alternate = document.getElementById("alternate");
  const started = new Set();
  function activate() {
    const managed = location.pathname === "/admin/managed";
    const id = managed ? "managed-shell" : "accounts-shell";
    if (!document.getElementById(id)) alternate.replaceWith(alternate.content);
    const current = document.getElementById(id);
    for (const shell of document.querySelectorAll(".shell")) {
      if (shell !== current && !shell.hidden) shell.dispatchEvent(new Event("console-leave"));
      shell.hidden = shell !== current;
    }
    document.title = (managed ? "CF 渠道托管" : "Cookie 账号池") + " · Muse Relay";
    if (!started.has(id)) {
      (managed ? startManaged : startAccounts)();
      started.add(id);
    } else {
      current.dispatchEvent(new Event("console-route"));
    }
  }
  window.addEventListener("popstate", activate);
  document.addEventListener("click", event => {
    const link = event.target.closest(".m-nav a");
    if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (link.href !== location.href) history.pushState(null, "", link.href);
    activate();
  });
  activate();
}

function mobileConsole(shell, setup) {
  const narrow = matchMedia("(max-width: 720px)");
  let dispose;
  const icons = {
    channels: '<rect x="3" y="4" width="18" height="13" rx="3"/><path d="M12 17v4m-5 0h10"/>',
    accounts: '<circle cx="9" cy="8" r="3.5"/><path d="M2 20v-2a7 5 0 0 1 14 0v2H2Zm13-15a3 3 0 0 1 0 6m3 3q4 1 4 6h-3"/>',
    approvals: '<path d="m12 2 9 4v6q0 6-9 10-9-4-9-10V6Zm-4 10 3 3 5-6"/>',
    push: '<path d="m2 10 20-8-8 20-3-9Zm9 3L22 2"/>',
    arrow: '<path d="m9 5 7 7-7 7"/>',
    tune: '<path d="M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11"/><circle cx="10" cy="6" r="2"/><circle cx="16" cy="12" r="2"/><circle cx="8" cy="18" r="2"/>',
    pulse: '<path d="M2 12h5l3-9 4 18 3-9h5"/>',
    key: '<circle cx="8" cy="8" r="5"/><path d="m12 12 9 9m-5-5 3-3m0 6 3-3"/>',
    device: '<rect x="5" y="5" width="14" height="14" rx="3"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/><rect x="9" y="9" width="6" height="6"/>',
    edit: '<path d="M4 16 17 3l4 4L8 20l-5 1Z"/>',
    check: '<path d="m5 12 5 5 9-11"/>'
  };
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function glyph(name) {
    const span = el("span", "m-icon");
    span.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + icons[name] + '</svg>';
    return span;
  }
  function action(text, run, cls = "m-action") {
    const button = el("button", cls, text);
    button.type = "button";
    button.addEventListener("click", run);
    return button;
  }
  function row(text, icon, run, hint = "") {
    const b = action("", run, "m-row");
    b.append(glyph(icon), el("span", "", text), el("small", "", hint), glyph("arrow"));
    return b;
  }
  function mount() {
    const undo = [];
    const on = (target, event, fn, capture = false) => {
      target.addEventListener(event, fn, capture);
      undo.push(() => target.removeEventListener(event, fn, capture));
    };
    // Move the original controls so their values, validation, and listeners survive rotation.
    function move(node, parent) {
      const marker = document.createComment("mobile");
      node.before(marker);
      parent.append(node);
      undo.push(() => marker.replaceWith(node));
      return node;
    }
    const root = el("div", "m-console");
    const header = el("header", "m-bar");
    const main = shell.querySelector(".main");
    const nav = el("div", "m-nav");
    nav.setAttribute("role", "navigation");
    nav.setAttribute("aria-label", "移动端导航");
    const links = [
      ["channels","渠道","/admin/managed"],["accounts","账号","/admin"],
      ["approvals","审批","/admin#approvals"],["push","推送",location.pathname.startsWith("/admin/managed/bots/") ? location.pathname + "#push" : "/admin/managed#push"]
    ];
    for (const [key, title, url] of links) {
      const link = el("a");
      link.href = url;
      link.dataset.page = key;
      link.append(glyph(key), el("span","",title));
      nav.append(link);
    }
    const dialog = el("dialog", "m-sheet");
    dialog.setAttribute("aria-labelledby",shell.id + "-sheet-title");
    function sheet(title) {
      const close = action("×", () => dialog.close(), "m-close");
      close.setAttribute("aria-label", "关闭");
      const h = el("h2","",title);
      h.id = shell.id + "-sheet-title";
      const top = el("div","m-line");
      top.append(h,close);
      dialog.replaceChildren(top);
      dialog.showModal();
      return dialog;
    }
    function heading(title, button) {
      const bar = el("div","m-line m-heading");
      bar.append(el("h1","",title));
      if (button) bar.append(button);
      return bar;
    }
    function hero() {
      const card = el("section","m-hero");
      card.append(main.querySelector(".relay-lines").cloneNode(true));
      return card;
    }
    const addInstallAction = install({sheet,el,action,dialog,undo,shell});
    const more = action("•••", () => {
      const panel = sheet("控制台");
      const logout = shell.querySelector(".account-actions form").cloneNode(true);
      logout.querySelector("button").className = "secondary";
      addInstallAction(panel);
      panel.append(el("p","muted","所有时间均为北京时间"),logout);
    });
    more.setAttribute("aria-label","控制台菜单");
    const refresh = action("", () => shell.querySelector("#check, #refresh").click());
    refresh.setAttribute("aria-label","刷新状态");
    refresh.append(shell.querySelector("#check svg, #refresh svg").cloneNode(true));
    header.append(shell.querySelector(".brand").cloneNode(true),shell.querySelector(".environment").cloneNode(true),refresh,more);
    root.append(header,nav,dialog);
    main.before(root);
    const pages = new Map();
    function page(key) {
      const section = el("section","m-page m-" + key);
      pages.set(key, section);
      root.append(section);
      return section;
    }
    function show(key, tab = key) {
      if (dialog.open) dialog.close();
      for (const [name, section] of pages) section.hidden = name !== key;
      for (const link of nav.children) {
        if (link.dataset.page === tab) link.setAttribute("aria-current","page");
        else link.removeAttribute("aria-current");
      }
      root.dataset.view = key;
      if (!shell.hidden) window.scrollTo(0,0);
    }
    try {
      const route = setup({ root, main, page, el, action, row, glyph, heading, hero, sheet, show, move, on, undo });
      document.body.classList.add("mobile-console");
      if (document.body.hasAttribute("data-combined")) on(shell, "console-route", route);
      else on(window, "hashchange", route);
      on(shell, "console-leave", () => { if (dialog.open) dialog.close(); });
      route();
    } catch (error) {
      cleanup();
      throw error;
    }
    function cleanup() {
      if (dialog.open) dialog.close();
      for (const restore of undo.reverse()) restore();
      root.remove();
      document.body.classList.remove("mobile-console");
    }
    return cleanup;
  }
  function resize() {
    if (narrow.matches && !dispose) dispose = mount();
    else if (!narrow.matches && dispose) { dispose(); dispose = undefined; }
  }
  narrow.addEventListener("change", resize);
  resize();
}
`;
