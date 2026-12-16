import { env, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { adminPage } from "../src/admin-page";
import { MuseCredentials } from "../src/credentials";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_MANAGED_CHANNEL_HEADER, PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";
import { ManagedStore } from "../src/managed/store";
import { NativeConversations } from "../src/managed/native";
import type { MuseRpc } from "../src/noise";

const accountsUrl = "https://internal/admin/accounts";
const json = (payload: unknown) => ({ method: "POST", body: JSON.stringify(payload), headers: { "Content-Type": "application/json" } });
const accountEnv = () => ({
  ...env,
  CREDENTIALS: { getByName: () => ({ fetch: async (request: Request) => Response.json({
    ok: true, configured: false, generation: Number(request.headers.get("X-Muse-Internal-Generation")),
  }) }) },
}) as unknown as Env;
type Account = { id: string; managed_channels: string[] };
type AccountList = { accounts: Account[] };

it("exposes two accessible channel choices and supports zero, one, or two stored selections", async () => {
  const html = await adminPage(false, true).text();
  expect(html).toContain('id="new-account-weixin"');
  expect(html).toContain('id="new-account-wecom"');
  expect(html).toContain('可用渠道（可多选）');
  expect(html).toContain('set_managed_channels');
  await runInDurableObject(env.CREDENTIALS.getByName("account-channel-crud"), async (_instance, state) => {
    const creds = new MuseCredentials(state, accountEnv());
    let response = await creds.fetch(new Request(accountsUrl));
    expect((await response.json<AccountList>()).accounts[0]?.managed_channels).toEqual(["weixin", "wecom"]);
    response = await creds.fetch(new Request(accountsUrl, json({ action: "create", label: "Fixture", id: "second-wecom", managed_channels: ["wecom"] })));
    expect(response.status).toBe(200);
    expect((await response.json<AccountList>()).accounts.find((a) => a.id === "second-wecom")?.managed_channels).toEqual(["wecom"]);
    for (const selection of [["wecom", "weixin"], []]) {
      response = await creds.fetch(new Request(accountsUrl, json({ action: "set_managed_channels", id: "second-wecom", managed_channels: selection })));
      expect(response.status).toBe(200);
      expect((await response.json<AccountList>()).accounts.find((a) => a.id === "second-wecom")?.managed_channels)
        .toEqual(selection.length ? ["weixin", "wecom"] : []);
    }
    response = await creds.fetch(new Request(accountsUrl, json({ action: "set_managed_channels", id: "second-wecom", managed_channels: ["unknown"] })));
    expect(response.status).toBe(400);
    const restarted = new MuseCredentials(state, accountEnv());
    response = await restarted.fetch(new Request(accountsUrl));
    expect((await response.json<AccountList>()).accounts.find((a) => a.id === "second-wecom")?.managed_channels).toEqual([]);
  });
});

it("allocates new sessions only from the selected channel and keeps existing sessions pinned", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("account-channel-pool"), async (_instance, state) => {
    const creds = new MuseCredentials(state, accountEnv());
    await creds.fetch(new Request(accountsUrl));
    state.storage.sql.exec("UPDATE muse_accounts SET managed_channels=? WHERE id=?", '["weixin"]', PRIMARY_ACCOUNT_ID);
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at,managed_channels) VALUES ('second-wecom','Fixture',1,1,?)", '["wecom"]');
    const dispatch = vi.spyOn(creds as unknown as { dispatchAccount(id: string): Promise<Response> }, "dispatchAccount");
    dispatch.mockImplementation(async (id) => Response.json({ selected: id }));
    const select = (channel?: string, account?: string) => {
      const headers = new Headers({ Upgrade: "websocket" });
      if (channel) headers.set(MUSE_MANAGED_CHANNEL_HEADER, channel);
      if (account) headers.set(MUSE_ACCOUNT_HEADER, account);
      return creds.fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, { headers }));
    };
    expect(await (await select("weixin")).json()).toEqual({ selected: PRIMARY_ACCOUNT_ID });
    expect(await (await select("wecom")).json()).toEqual({ selected: "second-wecom" });
    expect(await (await select(undefined, PRIMARY_ACCOUNT_ID)).json()).toEqual({ selected: PRIMARY_ACCOUNT_ID });
    expect((await select("wecom", PRIMARY_ACCOUNT_ID)).status).toBe(409);
    state.storage.sql.exec("UPDATE muse_accounts SET managed_channels='[]' WHERE id='second-wecom'");
    const blocked = await select("wecom");
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({ error: "no_enabled_accounts_for_channel" });
    expect(dispatch.mock.calls.map(([id]) => id)).toEqual([PRIMARY_ACCOUNT_ID, "second-wecom", PRIMARY_ACCOUNT_ID]);
  });
});

it("passes the incoming channel to new-session allocation, not to an already pinned session", async () => {
  await runInDurableObject(env.MOBILE.getByName("account-channel-native"), async (_instance, state) => {
    const store = new ManagedStore(state.storage.sql);
    const owner = { account: "fixture-muse", vm: "fixture-vm" };
    const rpc = { call: async (path: string) => path === "/session/start" ? { session_id: "fixture-session" } : {}, open: async () => 1 } as unknown as MuseRpc;
    const selections: Array<string | undefined> = [];
    const native = new NativeConversations(store, (operation, target, _excluded, channel) => {
      if (!target) selections.push(channel);
      return operation(rpc, owner);
    }, (op) => state.storage.transactionSync(op), () => {}, async () => [owner.account]);
    const incoming = { channel: "wecom" as const, account: "fixture-wecom", chat: "fixture-chat", sender: "fixture-chat", group: false, context: "" };
    await native.forward(store.ingest({ ...incoming, id: "msg-1", text: "first" })!);
    await native.forward(store.ingest({ ...incoming, id: "msg-2", text: "second" })!);
    expect(selections).toEqual(["wecom"]);
  });
});
