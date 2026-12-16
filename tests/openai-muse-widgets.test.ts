import { describe, expect, it } from "vitest";
import { formatMuseAssistantText } from "../src/openai-muse-widgets";

const option = (widget_id: string, ...options: unknown[]) => ({ widget_id, kind: "option", data: { options } });
const marker = "[[hatch_widget:widget-53a51478-a6c7-4b91-89d2-c4d852beee48]]";

describe("OpenChat Muse assistant text", () => {
  it("preserves existing prose, Markdown, and the streamed prefix when the widget is unavailable", () => {
    const text = "  你想了解哪一个？\n\n• Muse 能做什么\n• [示例](https://example.com)";
    expect(formatMuseAssistantText(text + "\r\n\r\n" + marker)).toBe(text);
    expect(formatMuseAssistantText("前" + marker + "后")).toBe("前后");
    expect(formatMuseAssistantText(text + "  ", [option("other", "无关")])).toBe(text + "  ");
    expect(formatMuseAssistantText("你问的是哪个？\n" + marker, undefined, true))
      .toMatch(/^你问的是哪个？\n\n这里有一个原版选项卡/);
    expect(formatMuseAssistantText("")).toBe("");
  });

  it("renders only matching choices, in text order, for both token forms", () => {
    const text = "颜色？\n\n[hatch_widget:widget-a]\n\n尺寸？[[hatch_widget:widget-b]]\n还有别的也可以说。";
    expect(formatMuseAssistantText(text, [
      option("widget-b", "小", "大"),
      option("unused", "绝不能显示"),
      option("widget-a", " 红色 ", 22, false, null, "", "蓝色"),
    ])).toBe("颜色？\n\n1. 红色\n2. 蓝色\n\n尺寸？\n\n1. 小\n2. 大\n\n还有别的也可以说。");
  });

  it("does not invent a question or expose action data when a widget is the only content", () => {
    const text = " [[hatch_widget:widget-a]] \r\n";
    expect(formatMuseAssistantText(text, [option("widget-a", "继续", "取消")])).toBe("1. 继续\n2. 取消");
    const fallback = "此处无法显示交互组件，请让 Muse 用文字说明。";
    for (const widgets of [undefined, "bad", [null], [option("other", "无关")],
      [{ widget_id: "widget-a", kind: "html", fallback_text: "私有内容", data: { options: ["继续"] } }],
      [option("widget-a", { action: "confirm", value: "私有内容" })],
      [option("widget-a", "继续"), option("widget-a", "撤销")]]) {
      expect(formatMuseAssistantText(text, widgets)).toBe(fallback);
    }
  });

  it("renders a reused widget once and keeps nested tokens and Markdown images out of labels", () => {
    const widget = { ...option("widget-a", marker, "继续\n确认", "![图](https://example.com)"),
      state: { data: { selectedText: "私有内容" } }, fallback_text: "私有内容" };
    const text = "选一个：[[hatch_widget:widget-a]][hatch_widget:widget-a]";
    expect(formatMuseAssistantText(text, [widget])).toBe("选一个：\n\n1. 继续 确认\n2. !\\[图\\](https://example.com)");
  });
});
