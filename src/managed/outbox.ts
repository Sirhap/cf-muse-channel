import type { MuseRpc } from "../noise";
import { normalizeAllowedSandboxPath } from "./media";
import { MuseOwnerUnavailable, PRIMARY_ACCOUNT_ID, type MuseOwner, type OwnedRpc } from "./muse-owner";
import { failureCode, object, string, wecomFallbackTarget, type Channel, type ChannelConfig, type FallbackOrigin, type Incoming } from "./protocol";
import { channelReply } from "./reply";
import type { ManagedStore } from "./store";

const MAX_OUTBOX_CHUNK = 256 * 1024;
const CHANNELS = ["weixin", "wecom"] as const;
type Commit = (operation: () => void) => void;
type RouteLookup = (channel: Channel, account: string, chat?: string, group?: boolean, allowed?: string[]) => Incoming | null;

interface ParsedOutboxItem {
  route: Incoming;
  text: string;
  files: string[];
  fingerprint: string;
}

interface MissingWeixinContextItem {
  rowId: string;
  origin: FallbackOrigin;
  text: string;
  files: string[];
  fingerprint: string;
}
interface OutboxPosition {
  offset: number;
  namespace: string;
}

function byteOffset(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Appends after /fs/stats may increase the total, but cannot move the requested interval. */
function matchesRange(headers: Headers | undefined, start: number, end: number, size: number) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers?.get("content-range") ?? "");
  return match && Number(match[1]) === start && Number(match[2]) === end
    && byteOffset(Number(match[3])) && Number(match[3]) >= size;
}

export function outboxPath(channel: Channel) {
  return `workspace/${channel}-bot/state/outbox.jsonl`;
}

/** 仅通过 CF 侧 Noise RPC（/fs/stats + HTTP Range 206）增量消费 VM 定时任务写入的 outbox.jsonl，支持文字与文件，并在微信缺少 context_token 时自动回退企微。 */
export class OutboxRelay {
  private deniedUntil = 0;

  resetRetry() { this.deniedUntil = 0; }

  constructor(
    private store: ManagedStore,
    private rpc: OwnedRpc,
    private commit: Commit,
    private latestRoute: RouteLookup,
    private verifiedSource: () => MuseOwner | undefined = () => undefined,
  ) {}

  offset(channel: Channel): number | null {
    const owner = this.store.get<MuseOwner>("outbox-source:" + channel);
    return owner ? this.position(channel, owner)?.offset ?? null : this.legacyOffset(channel);
  }

  status(channel: Channel): string {
    return this.store.get<string>("outbox-state:" + channel)
      ?? (this.legacyOffset(channel) === null ? "uninitialized" : "legacy_offset_unverified");
  }

  private recordState(channel: Channel, state: string) {
    const key = "outbox-state:" + channel;
    if (this.store.get<string>(key) !== state) this.store.set(key, state);
  }

  private legacyOffset(channel: Channel): number | null {
    const saved = this.store.get<number>("outbox_offset:" + channel);
    return byteOffset(saved) ? saved : null;
  }

  private positionKey(channel: Channel, owner: MuseOwner) {
    return "outbox-position:" + JSON.stringify([owner.account, owner.vm, channel]);
  }

  private position(channel: Channel, owner: MuseOwner) {
    return this.store.get<OutboxPosition>(this.positionKey(channel, owner));
  }

  private fileSize(stats: unknown, channel: Channel): number | null {
    const { entries } = object(stats);
    const path = outboxPath(channel);
    const entry = Array.isArray(entries) ? entries.map(object).find((row) =>
      row.path === path || string(row.path).endsWith("/" + path)) : undefined;
    return entry?.kind === "file" && byteOffset(entry.size) ? entry.size : null;
  }

  /** Resolve the actual primary VM and the migration inputs without changing either cursor. */
  inspect() {
    return this.rpc(async (client, owner) => {
      const stats = await client.call("/fs/stats", 0, "POST", { paths: CHANNELS.map(outboxPath) }, 10_000);
      return {
        vm_id: owner.vm,
        channels: Object.fromEntries(CHANNELS.map((channel) => [channel, {
          expected_offset: this.offset(channel),
          size: this.fileSize(stats, channel),
          state: this.status(channel),
        }])),
      };
    }, { account: PRIMARY_ACCOUNT_ID });
  }

  /** Attach an audited boundary or claim more pending attachments at the existing verified cursor. */
  async adopt(channel: Channel, expected: number | null, offset: number, vm: string, fileTasks: number[]) {
    const owner = { account: PRIMARY_ACCOUNT_ID, vm };
    return this.rpc(async (client) => {
      const sourceKey = "outbox-source:" + channel;
      const current = this.store.get<MuseOwner>(sourceKey);
      if (current?.account !== owner.account || current.vm !== vm) {
        const size = this.fileSize(await client.call("/fs/stats", 0, "POST", { paths: [outboxPath(channel)] }, 10_000), channel);
        if (size === null || offset > size) return false;
        if (offset > 0) {
          const tail = await client.raw("/media/raw/" + outboxPath(channel), 0, "GET",
            { range: `bytes=${offset - 1}-${offset - 1}` }, 15_000, 4096);
          if (tail.status !== 206 || !matchesRange(tail.headers, offset - 1, offset - 1, size)
              || tail.body.length !== 1 || tail.body[0] !== 0x0a) return false;
        }
      }
      let adopted = false;
      this.commit(() => {
        if (this.offset(channel) !== expected) return;
        const existing = this.store.get<MuseOwner>(sourceKey);
        const sameSource = existing?.account === owner.account && existing.vm === vm;
        // An already verified source accepts more attachments without moving its cursor.
        if (sameSource && (!fileTasks.length || expected !== offset)) return;
        const old = this.position(channel, owner);
        if (old && old.offset !== offset) return;
        for (const id of fileTasks) {
          const task = this.store.sql.exec<{ message_id: string }>(
            "SELECT t.message_id FROM tasks t JOIN outbound o ON o.task_id=t.id WHERE t.id=? AND o.state='pending'", id).toArray()[0];
          const origin = task?.message_id.replace(/^fallback:/, "") ?? "";
          const bound = this.store.get<MuseOwner>("outbound-owner:" + id);
          if (!this.store.get<string[]>("outbound-files:" + id)?.length || (bound && (bound.account !== owner.account || bound.vm !== owner.vm))
              || !(origin.startsWith(`outbox:${channel}:`) || channel === "weixin" && origin.startsWith("outbox:wx-fallback:"))) return;
        }
        if (!sameSource) {
          const namespace = old?.namespace ?? (!existing && this.legacyOffset(channel) !== null ? "" : crypto.randomUUID() + ":");
          this.store.set(this.positionKey(channel, owner), { offset, namespace });
          this.store.set(sourceKey, owner);
          this.recordState(channel, "ready");
        }
        for (const id of fileTasks) {
          this.store.set("outbound-owner:" + id, owner);
          this.store.sql.exec(`DELETE FROM metadata WHERE key=(
            SELECT 'outbound-error:' || id FROM outbound WHERE task_id=?
          ) AND json_extract(value,'$.code')='muse_owner_unresolved'`, id);
        }
        adopted = true;
      });
      return adopted;
    }, owner);
  }

  async sync(configs: Partial<Record<Channel, ChannelConfig | null>>): Promise<number> {
    const active = CHANNELS.filter((channel) => Boolean(configs[channel]?.enabled));
    if (!active.length || Date.now() < this.deniedUntil) return 0;

    try {
      return await this.rpc(async (client, owner, transport) => {
        if (owner.account !== PRIMARY_ACCOUNT_ID) throw new MuseOwnerUnavailable("muse_owner_mismatch");
        // A Gadget may support chat but lack filesystem access. Retry at the
        // next primary verification instead of reopening it on each channel tick.
        const stats = await client.call("/fs/stats", 0, "POST", { paths: active.map(outboxPath) }, 10_000)
          .catch(error => {
            if (transport === "gadget" && failureCode(error) === "rpc_http_403") this.deniedUntil = Date.now() + 120_000;
            throw error;
          });
        return this.scan(client, owner, active, configs, stats);
      }, this.verifiedSource() ?? { account: PRIMARY_ACCOUNT_ID });
    } catch (error) {
      for (const channel of active) this.recordState(channel, failureCode(error));
      return 0;
    }
  }

  private async scan(client: MuseRpc, owner: MuseOwner, active: Channel[], configs: Partial<Record<Channel, ChannelConfig | null>>, stats: unknown) {
    const batches: { channel: Channel; start: OutboxPosition; nextOffset: number; items: ParsedOutboxItem[] }[] = [];
    const weixinMissingContext: MissingWeixinContextItem[] = [];
    const wecomFingerprints = new Set<string>();

    for (const channel of active) {
      const config = configs[channel]!;
      const source = this.store.get<MuseOwner>("outbox-source:" + channel);
      if (!source && this.legacyOffset(channel) !== null) {
        this.recordState(channel, "legacy_offset_unverified");
        continue;
      }
      if (source && (source.account !== owner.account || source.vm !== owner.vm)) {
        this.recordState(channel, "muse_owner_mismatch");
        continue;
      }
      const size = this.fileSize(stats, channel);
      if (size === null) {
        this.recordState(channel, "file_unavailable");
        continue;
      }

      const key = this.positionKey(channel, owner);
      const position = this.position(channel, owner);
      // 首次读取或同一 VM 文件截断时保留原有的末尾高水位语义。
      if (!position || size < position.offset) {
        this.commit(() => {
          this.store.set("outbox-source:" + channel, owner);
          this.store.set(key, { offset: size, namespace: position?.namespace ?? crypto.randomUUID() + ":" });
          this.recordState(channel, "ready");
        });
        continue;
      }
      const saved = position.offset;
      if (size === saved) { this.recordState(channel, "ready"); continue; }

      const end = Math.min(size - 1, saved + MAX_OUTBOX_CHUNK - 1);
      const result = await client.raw("/media/raw/" + outboxPath(channel), 0, "GET",
        { range: `bytes=${saved}-${end}` }, 15_000, MAX_OUTBOX_CHUNK + 4096);
      if (result.status !== 206 && result.status !== 200) {
        this.recordState(channel, "outbox_read_http_" + result.status);
        continue;
      }
      const bytes = result.body;
      // Keep the original cursor, but surface the loss of incremental reads to operators.
      if (result.status === 200 && (saved > 0 || bytes.length > end - saved + 1)) {
        this.recordState(channel, "range_unsupported");
        continue;
      }
      if (bytes.length !== end - saved + 1) {
        this.recordState(channel, "range_incomplete");
        continue;
      }
      if (result.status === 206 && !matchesRange(result.headers, saved, end, size)) {
        this.recordState(channel, "range_mismatch");
        continue;
      }
      this.recordState(channel, "ready");

      const newline = bytes.lastIndexOf(0x0a);
      if (newline < 0) {
        if (bytes.length >= MAX_OUTBOX_CHUNK) batches.push({ channel, start: position, nextOffset: saved + bytes.length, items: [] });
        continue;
      }
      const consumed = newline + 1;
      const nextOffset = saved + consumed;
      const textChunk = new TextDecoder().decode(bytes.subarray(0, consumed));
      const { items, missingContext } = this.parseLines(channel, config, textChunk, position);
      if (channel === "wecom") {
        for (const item of items) if (!item.route.group) wecomFingerprints.add(JSON.stringify([item.route.chat, item.fingerprint]));
      } else {
        weixinMissingContext.push(...missingContext);
      }
      batches.push({ channel, start: position, nextOffset, items });
    }

    // Only use a separately authorized WeCom destination for the same intended recipient.
    const wecomConfig = configs.wecom;
    const fallbackItems: (ParsedOutboxItem & { origin: FallbackOrigin })[] = [];
    if (wecomConfig?.enabled) {
      for (const missed of weixinMissingContext) {
        const target = wecomFallbackTarget(configs.weixin, wecomConfig, missed.origin);
        if (!target || wecomFingerprints.has(JSON.stringify([target, missed.fingerprint]))) continue;
        const recentWecom = this.latestRoute("wecom", wecomConfig.account, target, false);
        fallbackItems.push({
          origin: missed.origin,
          text: missed.text,
          files: missed.files,
          fingerprint: missed.fingerprint,
          route: {
            id: `outbox:wx-fallback:${missed.rowId}`,
            channel: "wecom",
            account: wecomConfig.account,
            chat: recentWecom?.chat ?? target,
            sender: recentWecom?.sender ?? target,
            group: false,
            text: missed.text || "[附件]",
            context: "",
          },
        });
      }
    }

    if (!batches.length) return 0;
    let queued = 0;
    this.commit(() => {
      if (batches.some(({ channel, start }) => this.store.get<MuseOwner>("outbox-source:" + channel)?.vm !== owner.vm
          || this.position(channel, owner)?.offset !== start.offset)) return;
      for (const batch of batches) {
        for (const item of batch.items) {
          const task = this.store.ingest(item.route);
          if (task) {
            this.store.complete(task, item.text ? channelReply(item.text) : "");
            if (item.files.length) this.store.setOutboundFiles(task.id, item.files, owner);
            queued++;
          }
        }
        this.store.set(this.positionKey(batch.channel, owner), { ...batch.start, offset: batch.nextOffset });
      }
      for (const fallback of fallbackItems) {
        const task = this.store.ingest(fallback.route);
        if (task) {
          this.store.complete(task, fallback.text ? channelReply(fallback.text) : "");
          this.store.set("wecom-fallback-origin:" + task.id, fallback.origin);
          if (fallback.files.length) this.store.setOutboundFiles(task.id, fallback.files, owner);
          this.store.set("outbox-fallback:weixin", { at: Date.now(), task_id: task.id, message_id: fallback.route.id });
          queued++;
        }
      }
    });
    return queued;
  }

  private parseLines(channel: Channel, config: ChannelConfig, chunk: string, position: OutboxPosition) {
    const items: ParsedOutboxItem[] = [];
    const missingContext: MissingWeixinContextItem[] = [];
    const lines = chunk.split("\n");
    for (let index = 0; index < lines.length; index++) {
      const rawLine = lines[index].trim();
      if (!rawLine) continue;
      let parsed: Record<string, unknown>;
      try { parsed = object(JSON.parse(rawLine)); }
      catch { continue; }

      const mode = string(parsed.mode);
      if (mode !== "send" && mode !== "send_file") continue;

      const text = (string(parsed.content) || string(parsed.text)).trim();
      if (text.length > 16000) continue;

      const files: string[] = [];
      if (mode === "send_file") {
        const safePath = normalizeAllowedSandboxPath(string(parsed.file_path));
        if (safePath) files.push(safePath);
      }
      if (!text && !files.length) continue;

      const rowId = position.namespace + (string(parsed.id) || `${position.offset}-${index}`);
      const group = channel === "wecom" && (parsed.chat_type === 2 || parsed.chattype === "group");
      const rawTarget = channel === "weixin" ? string(parsed.to_user_id) : string(parsed.chatid);
      const target = rawTarget || config.allowedSenders[0];
      if (!target) continue;

      const recent = this.latestRoute(channel, config.account, target, group, config.allowedSenders);
      if (group) {
        if (!recent || !config.allowedSenders.includes(recent.sender)) continue;
      } else if (!config.allowedSenders.includes(target)) {
        continue;
      }

      const fingerprint = `${text}\u0000${files.join(",")}`;
      const context = channel === "weixin" ? (recent?.context ?? "") : "";
      if (channel === "weixin" && !context) {
        this.store.set("outbox-skip:weixin", { at: Date.now(), reason: "weixin_context_unavailable", id: rowId });
        missingContext.push({ rowId, origin: { account: config.account, chat: target }, text, files, fingerprint });
        continue;
      }

      items.push({
        text,
        files,
        fingerprint,
        route: {
          id: `outbox:${channel}:${rowId}`,
          channel,
          account: config.account,
          chat: target,
          sender: recent?.sender ?? target,
          group,
          text: text || "[附件]",
          context,
        },
      });
    }
    return { items, missingContext };
  }
}
