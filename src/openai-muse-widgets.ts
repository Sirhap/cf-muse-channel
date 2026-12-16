import { object, string } from "./managed/protocol";

// Muse sends both [hatch_widget:id] and [[hatch_widget:id]] in display_text.
const WIDGET = /\[\[?hatch_widget:([^\[\]\s]+)\]\]?/g;

function choiceList(widget: unknown): string {
  const item = object(widget);
  const options = object(item.data).options;
  if (item.kind !== "option" || !Array.isArray(options)) return "";

  // Only display option labels. Never serialize widget state, actions or fallback markup.
  const lines: string[] = [];
  for (const value of options) {
    const label = string(value).trim();
    if (!label || label.includes("[hatch_widget:")) continue;
    // The iOS client renders Markdown; a label must not turn into an image, link or extra row.
    const plain = label.replace(/\s+/g, " ").replace(/[\\`*_~|\[\]<>]/g, "\\$&");
    lines.push((lines.length + 1) + ". " + plain);
  }
  return lines.join("\n");
}

/** Resolve only inline widgets belonging to this assistant message, as inert numbered text. */
export function formatMuseAssistantText(text: string, widgets?: unknown, reportMissing = false): string {
  if (!text.includes("[hatch_widget:")) return text;
  const byId = new Map<string, unknown>();
  if (Array.isArray(widgets)) {
    for (const widget of widgets) {
      const id = string(object(widget).widget_id);
      // Conflicting annotations cannot reliably identify the user's choices.
      if (id) byId.set(id, byId.has(id) ? null : widget);
    }
  }

  let cursor = 0;
  const parts: string[] = [];
  const seen = new Set<string>();
  let missing = false;
  for (const match of text.matchAll(WIDGET)) {
    if (seen.has(match[1])) continue;
    seen.add(match[1]);
    const choices = choiceList(byId.get(match[1]));
    if (!choices) { missing = true; continue; }
    const before = text.slice(cursor, match.index).replace(WIDGET, "");
    const prose = cursor ? before.trim() : before.trimEnd();
    if (prose) parts.push(prose);
    parts.push(choices);
    cursor = match.index! + match[0].length;
  }
  const tail = text.slice(cursor).replace(WIDGET, "");
  const remaining = cursor ? tail.trim() : tail.trimEnd();
  if (remaining) parts.push(remaining);
  if (missing && reportMissing && parts.length) {
    parts.push("这里有一个原版选项卡，但没有收到可显示的选项。你可以直接回文字，或让 Muse 用文字列出选项。");
  }
  return parts.join("\n\n") || "此处无法显示交互组件，请让 Muse 用文字说明。";
}
