import type { Channel } from "./protocol";

export const ADMIN_EDITOR_HEADER = "X-Muse-Admin-Editor";
export const BOT_SCOPE_HEADER = "X-Muse-Internal-Bot-Scope";
export const MANAGED_BOTS_PATH = "/admin/managed/bots";
export type ManagedBot = { slot: string; channel: Channel; account: string };
const slotPattern = /^(weixin|wecom)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function botSlotChannel(slot: string): Channel | null {
  return (slotPattern.exec(slot)?.[1] as Channel | undefined) ?? null;
}
const botReads = new Set(["status"]);
const botWrites = new Set(["reveal", "toggle", "connectivity", "wake", "push", "confirm-delivery"]);
export function managedBotRoute(path: string): { slot: string; channel: Channel; action: string } | null {
  if (!path.startsWith(MANAGED_BOTS_PATH + "/")) return null;
  const [slot, ...parts] = path.slice(MANAGED_BOTS_PATH.length + 1).split("/");
  const channel = botSlotChannel(slot);
  return channel ? { slot, channel, action: parts.join("/") } : null;
}
export function botActionAllowed(method: string, channel: Channel, action: string) {
  return method === "GET" && botReads.has(action) || method === "POST"
    && (botWrites.has(action) || action === channel || (channel === "weixin" && action === "weixin/qr"));
}
