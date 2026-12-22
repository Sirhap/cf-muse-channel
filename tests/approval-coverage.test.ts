import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { MuseCredentials } from "../src/credentials";
import { APPROVAL_EVENTS_HEADER } from "../src/approval-policy";
import { MANAGED_MUSE_SOCKET, MUSE_ACCOUNT_HEADER, MUSE_VM_HEADER, PRIMARY_ACCOUNT_ID } from "../src/managed/muse-owner";
import type { MuseRpc } from "../src/noise";

afterEach(() => vi.restoreAllMocks());

const automatic = "durable_object_alarm";
const secondary = "secondary";

function fixture(state: DurableObjectState, account = secondary) {
  const fetch = vi.fn(async () => Response.json({ ok: true, reconciled: true, accepted_total: 2 }));
  const ready = vi.fn(async () => [account]);
  const credentials = new MuseCredentials(state, {
    ...env,
    AUTO_APPROVAL_ENABLED: "true", AUTO_APPROVAL_EVENTS_ENABLED: "true",
    AUTO_APPROVAL_POLICY_JSON: '{"rules":[]}', MANAGED_CHANNELS_ENABLED: "true",
    MOBILE: { getByName: () => ({ approvalEventAccounts: ready }) },
    CREDENTIALS: { getByName: () => ({ fetch }) },
  } as unknown as Env);
  credentials.managedAccountIds();
  if (account === secondary) {
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=0");
    state.storage.sql.exec("INSERT INTO muse_accounts (id,label,enabled,created_at) VALUES ('secondary','S',1,1)");
  }
  const call = vi.fn(async (): Promise<unknown> => ({ pending_approvals: [] }));
  vi.spyOn(credentials as unknown as { useApprovalRpc(fn: (rpc: MuseRpc) => Promise<unknown>): Promise<unknown> },
    "useApprovalRpc").mockImplementation(fn => fn({ call } as unknown as MuseRpc));
  return { credentials, fetch, call, ready };
}

it.each([PRIMARY_ACCOUNT_ID, secondary])("does not reuse an in-flight scan after disconnect on %s", async account => {
  await runInDurableObject(env.CREDENTIALS.getByName("disconnect-" + account), async (_, state) => {
    const { credentials, fetch, call } = fixture(state, account);
    const scan = Promise.withResolvers<void>();
    if (account === secondary) fetch.mockImplementationOnce(async () => {
      await scan.promise;
      return Response.json({ ok: true, reconciled: true });
    });
    else call.mockImplementationOnce(async () => {
      await scan.promise;
      return { pending: [] };
    });
    const pending = credentials.checkApprovalEvent(account);
    expect(account === secondary ? fetch : call).toHaveBeenCalledOnce();
    await credentials.resumeApprovalPolling(account);
    scan.resolve();
    await pending;
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10000);
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1 });
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 0 });
    await state.storage.deleteAlarm();
  });
});

it("rechecks after a failed secondary event RPC even when readiness still reports the previous stream", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("failed-approval-event"), async (_, state) => {
    const { credentials, fetch } = fixture(state);
    await credentials.poll(automatic);
    await credentials.alarm();
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + 100000);
    fetch.mockRejectedValueOnce(new Error("local RPC unavailable"));
    await expect(credentials.checkApprovalEvent(secondary)).rejects.toThrow();
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10000);
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1 });
    await state.storage.deleteAlarm();
  });
});

it("does not treat partial, ambiguous or malformed Sentinel replies as proof of a complete scan", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("partial-approval-replies"), async (_, state) => {
    const { credentials, call } = fixture(state, PRIMARY_ACCOUNT_ID);
    const replies = [
      [{}], [{ pending: [], has_more: true }], [{ pending_approvals: [{}] }],
      [{ pending: [{ approval_id: "a" }] }, { approval_id: "b" }],
    ];
    for (const batch of replies) {
      for (const reply of batch) call.mockResolvedValueOnce(reply);
      expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1, reconciled: false });
    }
    state.storage.sql.exec("INSERT INTO alert_retries VALUES ('retry-alert','fixture',?,NULL)", Date.now() + 30000);
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1, reconciled: false });
    state.storage.sql.exec("DELETE FROM alert_retries");
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1, reconciled: true });
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 0 });
  });
});

it("does not carry an old account's late result over a replacement generation", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("replacement-approval"), async (_, state) => {
    const { credentials, fetch } = fixture(state);
    const delayed = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(delayed.promise);
    const old = credentials.poll(automatic);
    expect(fetch).toHaveBeenCalledOnce();
    state.storage.sql.exec("UPDATE muse_accounts SET generation=2 WHERE id='secondary'");
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1 });
    delayed.resolve(Response.json({ ok: true, reconciled: true, accepted_total: 9 }));
    expect(await old).toMatchObject({ ok: false });
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 0, total_accepted: 2 });
  });
});

it("never pushes a covered account past five minutes when another account still needs the fast cadence", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-deadline"), async (_, state) => {
    const { credentials } = fixture(state);
    await credentials.poll(automatic);
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=1");
    const now = Date.now() + 289000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    await credentials.alarm();
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(now + 11000);
    await state.storage.deleteAlarm();
  });
});

it("invalidates coverage when a targeted manual poll sees a partial result outside the coordinator", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("manual-approval-check"), async (_, state) => {
    const { credentials, fetch } = fixture(state);
    await credentials.poll(automatic);
    await credentials.alarm();
    fetch.mockResolvedValueOnce(Response.json({ poll_result: { ok: true, reconciled: false } }));
    const response = await credentials.fetch(new Request("https://internal/admin/approvals/poll", {
      method: "POST", headers: { "X-Muse-Account": secondary },
    }));
    expect(response.ok).toBe(true);
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10000);
    expect(await credentials.poll(automatic)).toMatchObject({ accounts_polled: 1 });
    await state.storage.deleteAlarm();
  });
});

it("does not overwrite a fast disconnect alarm with a concurrent slow schedule", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-schedule-race"), async (_, state) => {
    const { credentials } = fixture(state);
    const scheduler = credentials as unknown as { scheduleApprovalAlarm(deadline: number): Promise<void> };
    await Promise.all([
      credentials.resumeApprovalPolling(secondary),
      scheduler.scheduleApprovalAlarm(Date.now() + 120000),
    ]);
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 10000);
    await state.storage.deleteAlarm();
  });
});

it("advertises only the selected secondary account's matching VM for approval hints", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-account-vm"), async (_, state) => {
    const { credentials, fetch } = fixture(state);
    for (const vm of ["vm-new", "vm-old"]) {
      const pair = new WebSocketPair();
      pair[1].accept();
      fetch.mockResolvedValueOnce(new Response(null, {
        status: 101, webSocket: pair[0], headers: { [MUSE_VM_HEADER]: "vm-new" },
      }));
      const response = await credentials.fetch(new Request("https://internal" + MANAGED_MUSE_SOCKET, {
        headers: {
          Upgrade: "websocket", [APPROVAL_EVENTS_HEADER]: "1",
          [MUSE_ACCOUNT_HEADER]: secondary, [MUSE_VM_HEADER]: vm,
        },
      }));
      response.webSocket!.accept();
      response.webSocket!.close();
      pair[1].close();
      expect(response.headers.get(APPROVAL_EVENTS_HEADER)).toBe(vm === "vm-new" ? "1" : null);
    }
  });
});

it("slows repeated total outages across restarts but preserves fast recovery and alert retries", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-outage"), async (_, state) => {
    let now = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const tick = async (expected: number, fail = true) => {
      const { credentials, call, ready } = fixture(state, PRIMARY_ACCOUNT_ID);
      ready.mockResolvedValue([]);
      if (fail) call.mockRejectedValue(new Error("offline"));
      await state.storage.deleteAlarm();
      await credentials.alarm();
      expect(await state.storage.getAlarm()).toBe(now + expected);
      now += expected;
      return credentials;
    };
    await tick(30_000);
    await tick(60_000);
    const credentials = await tick(120_000);
    now -= 120_000;
    await credentials.resumeApprovalPolling(PRIMARY_ACCOUNT_ID);
    expect(await state.storage.getAlarm()).toBe(now + 10_000);
    now += 10_000;
    await tick(30_000, false);
    await tick(30_000);
    state.storage.sql.exec("INSERT INTO alert_retries VALUES ('alert','fixture',?,NULL)", now);
    await tick(30_000);
    await state.storage.deleteAlarm();
  });
});

it("does not delay a working account when the other one fails", async () => {
  await runInDurableObject(env.CREDENTIALS.getByName("approval-mixed-outage"), async (_, state) => {
    const now = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { credentials, fetch, ready } = fixture(state);
    state.storage.sql.exec("UPDATE muse_accounts SET enabled=1");
    ready.mockResolvedValue([]);
    fetch.mockRejectedValue(new Error("offline"));
    for (let i = 0; i < 4; i++) {
      await credentials.alarm();
      expect(await state.storage.getAlarm()).toBe(now + 30_000);
      await state.storage.deleteAlarm();
    }
  });
});
