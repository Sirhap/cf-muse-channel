import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

// Keep the test gate outside workerd. The coordinator and account must have separate I/O contexts.
const { outputFiles } = await build({
  stdin: { contents: `
    export { MuseCredentials } from "./src/credentials";
    export default {
      fetch(req, env) {
        const account = env.CREDENTIALS.getByName("primary-account");
        if (new URL(req.url).pathname === "/enabled") {
          return account.managedAccountIds().then(ids => Response.json(ids));
        }
        return account.fetch(req);
      }
    };`, resolveDir: process.cwd() },
  write: false, bundle: true, platform: "neutral", format: "esm", target: "es2022", external: ["cloudflare:workers"],
});

test("concurrent creates and rotation during deletion cannot publish stale credentials", { timeout: 20000 }, async () => {
  let gate;
  const checks = [];
  const mf = new Miniflare({
    modules: true, script: outputFiles[0].text, cf: false, compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"], bindings: { AUTO_APPROVAL_ENABLED: "false", MANAGED_CHANNELS_ENABLED: "false" },
    durableObjects: { CREDENTIALS: { className: "MuseCredentials", useSQLite: true } },
    outboundService: async (req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/session") return Response.json({ vm_id: "fixture-vm" });
      if (path === "/api/auth/check") {
        checks.push(req.headers.get("Cookie"));
        if (gate) {
          gate.entered.resolve();
          await gate.release.promise;
        }
        return Response.json({ access_token: "fixture" });
      }
      if (path === "/api/hatch/token") return Response.json({ token: "fixture" });
      // Exercise the existing verified-but-sleeping VM path.
      if (path === "/v1/noise" || path === "/api/hatch/vm/wake") return new Response(null, { status: 503 });
      throw new Error("unexpected outbound request");
    },
  });
  const post = (data) => mf.dispatchFetch("https://local.test/admin/accounts", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const id = "secondary";
  const current = () => mf.dispatchFetch("https://local.test/admin/current-cookie", {
    method: "POST", headers: { "X-Muse-Account": id },
  });
  const enabled = async () => (await (await mf.dispatchFetch("https://local.test/enabled")).json()).includes(id);
  try {
    gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const first = post({ action: "create", id, label: "A", cookie: "session=A" });
    await gate.entered.promise;
    assert.equal(await enabled(), false);
    const duplicate = await post({ action: "create", id, label: "B", cookie: "session=B" });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, "account_already_exists");
    gate.release.resolve();
    assert.equal((await first).status, 200);
    assert.deepEqual(checks, ["session=A"]);
    assert.equal((await (await current()).json()).cookie, "session=A");
    assert.equal(await enabled(), true);

    gate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const renewal = post({ action: "renew_all" });
    await gate.entered.promise;
    const deletion = post({ action: "delete", id });
    for (let i = 0; i < 100 && await enabled(); i++) await delay(10);
    assert.equal(await enabled(), false);
    gate.release.resolve();
    assert.equal((await deletion).status, 200);
    assert.equal((await renewal).status, 200);
    const empty = await post({ action: "create", id, label: "empty" });
    assert.equal(empty.status, 200);
    assert.equal((await empty.json()).accounts.find(row => row.id === id).configured, false);
    assert.equal((await current()).status, 404);
  } finally {
    gate?.release.resolve();
    await mf.dispose();
  }
});
