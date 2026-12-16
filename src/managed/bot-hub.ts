import { BotGateway } from "./gateway";
import { botSlotChannel, type ManagedBot } from "./bots";
import type { ChannelConfig, Incoming } from "./protocol";
import type { ManagedStore } from "./store";

// Share four starts across cold registrations, long polls and WebSocket upgrades.
// This leaves room for both primary channels: at most 4×8 + 8 polls and one primary
// handshake. This transport budget does not cap separate delivery or media requests.
const STARTS_PER_ALARM = 4;
type Binding = { revision: number; enabled: boolean };

/** Only the channels DO owns the persistent platform connections. A slot owns its own cursor and ledger. */
export class BotHub {
  private gateways = new Map<string, BotGateway>();
  private first = 0;
  private restoring = new Set<string>();
  private flushing = new Map<string, Promise<void>>();

  constructor(private store: ManagedStore, private mobile: Env["MOBILE"],
    private bots: () => ManagedBot[], private background: (work: Promise<void>) => void,
    private wake: (delay: number) => Promise<void>) {
    store.sql.exec(`CREATE TABLE IF NOT EXISTS bot_handoffs(
      id INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT NOT NULL, revision INTEGER NOT NULL, message TEXT NOT NULL)`);
    store.sql.exec("CREATE INDEX IF NOT EXISTS bot_handoffs_slot ON bot_handoffs(slot,id)");
  }

  private binding(slot: string) { return this.store.get<Binding>("bot-link:" + slot); }

  /** Registration stores only the revision and enabled bit. The secret stays in the slot's database. */
  install(slot: string, revision: number, config: ChannelConfig, cursor: string) {
    const channel = botSlotChannel(slot);
    if (!channel || !this.bots().some(bot => bot.slot === slot && bot.account === config.account && bot.channel === channel)) {
      throw new Error("unregistered_bot");
    }
    const previous = this.binding(slot);
    if (previous && previous.revision > revision) return false;
    const existing = this.gateways.get(slot);
    if (existing?.revision === revision) return true;
    existing?.close();
    this.gateways.delete(slot);
    if (!previous || previous.revision !== revision) {
      this.store.set("bot-link:" + slot, { revision, enabled: config.enabled });
    }
    if (config.enabled) {
      const gateway = new BotGateway(revision, channel, config, cursor, async (messages, before, next) => {
        if (this.gateways.get(slot) !== gateway) return false;
        if (channel === "wecom") {
          // No upstream cursor on WeCom. Stage before the RPC and let the slot deduplicate lost ACKs.
          for (const msg of messages) this.store.sql.exec(
            "INSERT INTO bot_handoffs(slot,revision,message) VALUES (?,?,?)", slot, revision, JSON.stringify(msg));
          await this.flush(slot);
          return true;
        }
        // A lost RPC reply may mean that the slot already committed the next cursor.
        // Reload from its durable state before polling again, never guess from the response.
        let accepted = false;
        try {
          accepted = await this.mobile.getByName(slot).receiveBotBatch(revision, messages, before, next);
          return accepted;
        } finally {
          if (!accepted && this.gateways.get(slot) === gateway) {
            this.gateways.delete(slot);
            gateway.close();
            await this.wake(1000);
          }
        }
      }, this.background, this.wake);
      this.gateways.set(slot, gateway);
    }
    return true;
  }

  get(slot: string, revision: number) {
    const gateway = this.gateways.get(slot);
    return gateway?.revision === revision ? gateway : undefined;
  }

  private flush(slot: string): Promise<void> {
    const running = this.flushing.get(slot);
    if (running) return running;
    const work = this.drain(slot).finally(() => this.flushing.delete(slot));
    this.flushing.set(slot, work);
    return work;
  }

  private async drain(slot: string) {
    for (let i = 0; i < 10; i++) {
      const item = this.store.sql.exec<{id: number; revision: number; message: string}>(
        "SELECT id,revision,message FROM bot_handoffs WHERE slot=? ORDER BY id LIMIT 1", slot).toArray()[0];
      if (!item) return;
      // An explicit false rejects an obsolete binding. Never reroute that message to the new configuration.
      await this.mobile.getByName(slot).receiveBotBatch(item.revision, [JSON.parse(item.message) as Incoming]);
      this.store.sql.exec("DELETE FROM bot_handoffs WHERE id=?", item.id);
    }
    await this.wake(1000);
  }

  /** After eviction, ask each enabled slot to re-register. A paused slot never needs a live transport. */
  tick() {
    const bots = this.bots();
    const start = this.first;
    let remaining = STARTS_PER_ALARM;
    let deferred = false;
    for (let i = 0; i < bots.length; i++) {
      const index = (start + i) % bots.length;
      const { slot } = bots[index];
      const gateway = this.gateways.get(slot);
      if (!gateway && (this.restoring.has(slot) || !this.binding(slot)?.enabled)) continue;
      if (!gateway || gateway.needsStart) {
        if (!remaining) {
          // Resume at the first deferred bot, even if earlier polls finish immediately.
          if (!deferred) this.first = index;
          deferred = true;
          continue;
        }
        remaining--;
      }
      if (gateway) gateway.tick();
      else {
        this.restoring.add(slot);
        // Registration wakes the hub. Do not bypass the per-alarm start budget on cold boot.
        this.background(this.mobile.getByName(slot).syncBotGateway()
          .catch(() => this.wake(5000)).finally(() => { this.restoring.delete(slot); }));
      }
    }
    if (deferred) this.background(this.wake(100));
    // Internal RPCs are separate from outbound fetches (at most 20 slots × 10 handoffs).
    // A broken slot cannot block another slot's durable queue.
    for (const { slot } of this.store.sql.exec<{slot: string}>("SELECT DISTINCT slot FROM bot_handoffs").toArray()) {
      this.background(this.flush(slot).catch(() => this.wake(5000)));
    }
  }

  needsAlarm() {
    return this.gateways.size > 0 || this.bots().some(bot => this.binding(bot.slot)?.enabled)
      || this.store.sql.exec("SELECT 1 FROM bot_handoffs LIMIT 1").toArray().length > 0;
  }
}
