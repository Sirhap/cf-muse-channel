import { adminIcons } from "./admin-icons";

const manifestPath = "/admin/manifest.webmanifest";
const iconPath = (size: number) => "/admin/muse-relay-" + size + ".png";

export const installHead = `<link rel="manifest" href="${manifestPath}">
<link rel="apple-touch-icon" sizes="180x180" href="${iconPath(180)}">
<meta name="apple-mobile-web-app-title" content="Muse Relay">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#f2f6f6" media="(max-width: 720px)">`;

/** Install metadata is public and independent of admin sessions. Never cache the console itself. */
export function installAsset(path: string): Response | null {
  const headers = { "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
  if (path === manifestPath) {
    return Response.json({
      id: "/admin", name: "Muse Relay", short_name: "Muse Relay", lang: "zh-CN",
      start_url: "/admin", scope: "/admin", display: "standalone",
      background_color: "#f2f6f6", theme_color: "#f2f6f6",
      icons: [192, 512].map(size => ({ src: iconPath(size), sizes: size + "x" + size, type: "image/png" })),
    }, { headers: { ...headers, "Content-Type": "application/manifest+json" } });
  }
  for (const size of [180, 192, 512] as const) {
    if (path === iconPath(size)) {
      const bytes = Uint8Array.from(atob(adminIcons[size]), c => c.charCodeAt(0));
      return new Response(bytes, { headers: { ...headers, "Content-Type": "image/png" } });
    }
  }
  return null;
}

/** Loaded once per signed-in page. The install event may arrive before or after mobile layout mounts. */
export const installScript = String.raw`
function homeScreenInstall() {
  const ua = navigator.userAgent;
  const ios = /iPhone|iPod|iPad/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const android = /Android/i.test(ua);
  const key = "muse-relay.install.v1";
  const week = 7 * 24 * 60 * 60 * 1000;
  const standalone = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  let promptEvent, installed = false, shown = false;
  const available = () => (ios || android) && !installed && !standalone();

  function readChoice() {
    for (const store of ["localStorage", "sessionStorage"]) {
      try {
        const choice = window[store].getItem(key);
        if (choice) return choice;
      } catch { /* Private browsing may restrict both storage APIs. */ }
    }
    return "";
  }
  function remember(value) {
    for (const store of ["localStorage", "sessionStorage"]) {
      try { window[store].setItem(key, value); return store; }
      catch { /* Fall back to the current session when persistent storage is blocked. */ }
    }
    return "";
  }
  if (android) {
    window.addEventListener("beforeinstallprompt", event => {
      if (!available() || !matchMedia("(max-width: 720px)").matches) return;
      event.preventDefault();
      promptEvent = event;
    });
    window.addEventListener("appinstalled", () => {
      installed = true;
      promptEvent = null;
      remember("never");
    });
  }

  function attach({sheet, el, action, dialog, undo, shell}) {
    function open(manual = false) {
      if (!available()) return;
      const panel = sheet("添加到主屏幕");
      const intro = el("div","install-intro");
      const logo = el("img");
      logo.src = "/admin/muse-relay-180.png";
      logo.alt = "";
      const copy = el("div");
      copy.append(el("strong","","Muse Relay"),el("p","muted","从主屏幕直接打开管理台，快速查看账号和渠道。"));
      intro.append(logo,copy);
      const steps = el("ol","install-steps");
      const inApp = /MicroMessenger|Weibo|QQ\//i.test(ua);
      const instructions = ios ? [
        "轻点 Safari 的共享按钮。如果没看到，先点页面菜单，再选「共享」。",
        "向下滑动，选择「添加到主屏幕」。",
        "如有「作为网页 App 打开」，请打开它，再点「添加」。",
      ] : ["打开 Chrome 右上角的菜单。","选择「添加到主屏幕」或「安装应用」。","按系统提示确认添加。"];
      if ((ios && !/Safari\//i.test(ua)) || inApp) instructions.unshift(ios ? "先在 Safari 中打开此页面。" : "先在 Chrome 中打开此页面。");
      const symbols = ios ? [
        '<path d="M8 9H4v12h16V9h-4M12 15V2m-4 4 4-4 4 4"/>',
        '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M12 7v10M7 12h10"/>',
        '<path d="m4 12 5 5L20 6"/>',
      ] : [];
      for (const [index,text] of instructions.entries()) {
        const step = el("li","");
        step.append(el("span","",text));
        const path = symbols[index + symbols.length - instructions.length];
        if (path) {
          const icon = el("span","m-icon");
          icon.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + path + '</svg>';
          step.append(icon);
        }
        steps.append(step);
      }
      const choices = el("div","install-choices");
      const note = el("p","muted");
      note.setAttribute("role","status");
      note.hidden = true;
      const guide = () => {
        steps.hidden = false;
        start.hidden = true;
        later.textContent = "知道了";
      };
      const start = action(promptEvent ? "安装到主屏幕" : "查看添加教程",async()=>{
        if (!promptEvent) { guide(); return; }
        const event = promptEvent;
        promptEvent = null;
        start.disabled = true;
        try {
          await event.prompt();
          const choice = await event.userChoice;
          if (choice?.outcome === "accepted") remember("never");
          if (panel.contains(start)) panel.close();
        } catch { guide(); }
      },"primary m-wide");
      const later = action("稍后提醒",()=>panel.close(),"secondary");
      const never = action("不再提醒",()=>{
        const store = remember("never");
        if (store === "localStorage") { panel.close(); return; }
        note.textContent = store ? "浏览器限制了存储，本次会话内不再提醒。" : "浏览器无法保存偏好，关闭页面后可能再次提醒。";
        note.hidden = false;
        later.textContent = "关闭";
      },"quiet");
      steps.hidden = true;
      choices.append(later,never);
      panel.append(intro,steps,start,choices,note);
      if (manual && !promptEvent) guide();
    }

    if (!available()) return () => {};
    const choice = readChoice();
    if (!shown && choice !== "never" && !(Number(choice) > Date.now())) {
      const timer = setTimeout(()=>{
        if (shown || shell?.hidden || !available() || document.hidden || dialog.open || document.querySelector("dialog[open], #cookie-modal:not([hidden])")
            || document.activeElement !== document.body || readChoice() === "never") return;
        shown = true;
        // Closing, navigating away and "later" all snooze the same origin, including the other console page.
        remember(String(Date.now() + week));
        open();
      }, 1000);
      undo.push(()=>clearTimeout(timer));
    }
    return panel => {
      if (available()) panel.append(action("添加到主屏幕",()=>open(true),"secondary m-wide"));
    };
  }
  return attach;
}
`;
