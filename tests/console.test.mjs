import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/managed/page.ts"], bundle: true, platform: "node", format: "esm", write: false });
const { managedPage } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));
const html = await managedPage(false, undefined, "accounts").text();
const script = html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
const tick = () => new Promise(resolve => setImmediate(resolve));

function element(id) {
  const listeners = new Map();
  return { id, dataset: {}, hidden: true, value: "", setAttribute() {}, replaceChildren() {}, appendChild() {}, focus() {},
    addEventListener(name, fn) { listeners.set(name, fn); },
    fire(name) { return listeners.get(name)({ preventDefault() {} }); },
  };
}

function start(controller, fetch) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, element(id));
    return nodes.get(id);
  };
  const form = get("push-form");
  form.elements = { text: get("text"), channel: get("channel"), chat: get("chat") };
  form.querySelector = () => get("push-submit");
  const editor = get("editor-weixin");
  editor.dataset.channel = "weixin";
  editor.elements = Object.fromEntries(["account","senders","approvers","secret","enabled"].map(id => [id, get(id)]));
  editor.querySelectorAll = () => Object.values(editor.elements);
  editor.querySelector = selector => get(selector);
  const document = {
    body: { dataset: { authenticated: "true" } }, addEventListener() {}, getElementById: id => id === "openchat-generate" ? null : get(id),
    querySelectorAll: selector => selector === "form[data-channel]" ? [editor] : [],
    querySelector: selector => selector.includes("weixin") ? editor : null,
    createElement: element,
  };
  const context = vm.createContext({
    document, navigator: {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { pathname: "/admin", origin: "https://console.test" }, addEventListener() {}, setInterval() {}, clearTimeout() {}, setTimeout() {},
    crypto, AbortController, AbortSignal, fetch, confirm: () => true,
  });
  vm.runInContext(script.replace("startConsole(startAccounts, startManaged);", controller + "();"), context);
  return get;
}

test("authenticated account page loads one list, coalesces refreshes and polls the entire pool", async () => {
  const calls = [];
  const get = start("startAccounts", async (url, options) => {
    calls.push({ url, headers: options.headers });
    if (url.endsWith("/mode")) return Response.json({ mode: options.headers["X-Muse-Approval-Mode"] || "allow_always", enabled: true });
    return Response.json({ ok: true, accounts: [], approval: {}, poll_result: { enabled: true } });
  });
  await tick();
  const expected = ["/admin/accounts", "/admin/approvals/mode", "/admin/channels", "/admin/cookie"];
  assert.deepEqual(calls.map(c => c.url).sort(), expected);
  calls.length = 0;
  get("check").fire("click");
  get("check").fire("click");
  await tick();
  assert.deepEqual(calls.map(c => c.url).sort(), expected);
  const mode = get("automatic-approval-mode");
  assert.equal(mode.value, "allow_always");
  mode.value = "allow_once";
  mode.fire("change");
  await tick();
  assert.equal(calls.at(-1).headers["X-Muse-Approval-Mode"], "allow_once");
  assert.equal(mode.disabled, false);
  get("poll-approvals").fire("click");
  await tick();
  const poll = calls.find(c => c.url === "/admin/approvals/poll");
  assert.ok(poll);
  assert.equal(new Headers(poll.headers).has("X-Muse-Account"), false);
});

function managedFixture() {
  const requests = [];
  const get = start("startManaged", async (url, options) => {
    if (url.endsWith("/bots")) return Response.json({ bots: [] });
    if (url.endsWith("/status")) return Response.json({ editor_configs: {
      weixin: { account: "wx", configured: true, allowedSenders: ["saved"] },
    } });
    const pending = Promise.withResolvers();
    requests.push({ payload: JSON.parse(options.body), reply: pending.resolve });
    return pending.promise;
  });
  return { get, requests };
}

test("displays the real receipt, reuses an uncertain request ID, and preserves later drafts", async () => {
  const { get, requests } = managedFixture();
  await tick();
  const submit = () => get("push-form").fire("submit");
  const receipt = { task_id: 1, channel: "weixin", chat: "alice" };
  get("text").value = "first";
  get("channel").value = "weixin";
  const first = submit();
  requests[0].reply(Response.json({ ...receipt, ok: false, delivery_state: "unknown" }, { status: 502 }));
  await first;
  assert.match(get("push-feedback").textContent, /#1.*待核对/);
  const second = submit();
  assert.equal(requests[0].payload.id, requests[1].payload.id);
  assert.ok(requests[0].payload.id);
  get("text").value = "new draft";
  get("push-form").fire("input");
  requests[1].reply(Response.json({ ...receipt, ok: true, delivery_state: "delivered" }));
  await second;
  assert.equal(get("text").value, "new draft");
  assert.match(get("push-feedback").textContent, /alice.*已确认投递/);
  assert.doesNotMatch(get("push-feedback").textContent, /undefined/);
  const third = submit();
  assert.notEqual(requests[2].payload.id, requests[0].payload.id);
  requests[2].reply(Response.json({ ...receipt, ok: true, delivery_state: "pending" }));
  await third;
  assert.equal(get("text").value, "");
});

test("a late channel save does not replace edits made during its request", async () => {
  const { get, requests } = managedFixture();
  await tick();
  const senders = get("senders");
  senders.value = "saved";
  senders.fire("input");
  const save = get("editor-weixin").fire("submit");
  senders.value = "next";
  senders.fire("input");
  requests[0].reply(Response.json({ ok: true }));
  await save;
  assert.equal(senders.value, "next");
  assert.match(get("output").textContent, /尚未保存/);
});

test("poll and mode changes exclude each other, including a failed save", async () => {
  const save = Promise.withResolvers();
  const poll = Promise.withResolvers();
  let polls = 0;
  const get = start("startAccounts", async (url, options) => {
    if (url.endsWith("/mode")) return options.method === "GET" ? Response.json({ mode: "allow_always" }) : save.promise;
    if (url.endsWith("/poll")) { polls++; return poll.promise; }
    return Response.json({ accounts: [] });
  });
  const mode = get("automatic-approval-mode");
  const button = get("poll-approvals");
  await tick();
  mode.value = "allow_once";
  mode.fire("change");
  assert.equal(button.disabled, true);
  button.fire("click");
  assert.equal(polls, 0);
  save.resolve(new Response(null, { status: 503 }));
  await tick();
  assert.equal(button.disabled, true);
  get("check").fire("click");
  await tick();
  assert.equal(button.disabled, false);
  button.fire("click");
  assert.equal(mode.disabled, true);
  poll.resolve(Response.json({ poll_result: { enabled: true } }));
  await tick();
  assert.equal(mode.disabled, false);
});

for (const failure of [false, true]) {
  test("late approval feedback stays with its account, failure=" + failure, async () => {
    const pending = Promise.withResolvers();
    const get = start("startAccounts", async url => {
      if (url.endsWith("/allow-always")) return pending.promise;
      if (url.endsWith("/pending")) return Response.json({ approvals: [
        { id: "test-id", method: "POST", host: "example.com", port: 443, scheme: "https" },
      ] });
      return Response.json({accounts: []});
    });
    const buttons = [];
    const rows = get("manual-approval-rows");
    rows.rows = [];
    rows.insertRow = () => ({ insertCell: () => ({
      appendChild(node) { if (node.id === "button") buttons.push(node); },
      querySelectorAll: () => buttons,
    }) });
    const account = get("manual-approval-account");
    account.value = "alice";
    account.fire("change");
    await tick();
    buttons[1].fire("click");
    account.value = "bob";
    account.fire("change");
    await tick();
    if (failure) pending.reject(new Error("offline"));
    else pending.resolve(Response.json({state: "rpc_accepted"}));
    await tick();
    assert.equal(get("manual-approval-feedback").textContent, "");
  });
}
