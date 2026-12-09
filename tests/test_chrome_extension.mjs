import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { requestInICloud } from "../chrome-extension/icloud.mjs";

test("Apple calls use tab credentials and only reach the resolved iCloud host", async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    delete globalThis.location;
    delete globalThis.document;
  });
  globalThis.location = new URL("https://www.icloud.com.example.org/");
  let host = "https://p129-maildomainws.icloud.com";
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(init.credentials, "include");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers?.Cookie, undefined);
    if (url === "https://setup.icloud.com/setup/ws/1/validate") {
      return Response.json({
        dsInfo: { dsid: "12345", isHideMyEmailFeatureAvailable: true },
        webservices: { maildomainws: { url: host } },
      });
    }
    const parsed = new URL(url);
    assert.equal(parsed.origin, host);
    assert.equal(parsed.searchParams.get("clientBuildNumber"), "2642Build35");
    assert.equal(parsed.pathname, "/v1/hme/reserve");
    assert.deepEqual(JSON.parse(init.body), { hme: "alias@icloud.com", label: "Test", note: "" });
    return Response.json({ success: false, error: { errorCode: -41015, retryAfter: 60 } });
  };
  assert.deepEqual(await requestInICloud("status", {}), { error: "tab" });
  assert.equal(calls, 0);

  globalThis.location = new URL("https://www.icloud.com/icloudplus/");
  globalThis.document = { scripts: [{ src: "https://www.icloud.com/system/icloud.com/2642Build35/en-us/main.js" }] };
  const { account } = await requestInICloud("status", {});
  assert.match(account, /^[a-f0-9]{64}$/);
  assert.deepEqual(await requestInICloud("generate", { account: "other" }), { error: "account" });
  const before = Date.now();
  const result = await requestInICloud("reserve", { account, label: "Test", email: "alias@icloud.com" });
  assert.equal(result.error, "rate");
  assert.ok(result.retryAt >= before + 60_000);
  assert.equal(calls, 4);

  host = "https://p129-maildomainws.icloud.com.example.org";
  assert.deepEqual(await requestInICloud("list", {}), { error: "service" });
  assert.equal(calls, 5);
});

test("Scheduler keeps its cooldown, waits for iCloud, and reconciles an interrupted reserve", async t => {
  const originalNow = Date.now;
  t.after(() => {
    Date.now = originalNow;
    delete globalThis.chrome;
  });
  let now = originalNow();
  Date.now = () => now;
  let tab = { id: 1, url: "https://www.icloud.com/", status: "complete", active: true };
  let activeAccount = "alice";
  let job, alarm, generateCount = 0;
  const reserved = [];
  const listeners = {};
  const event = name => ({ addListener: listener => { listeners[name] = listener; } });
  const noop = async () => {};
  const extensionUrl = "chrome-extension://test/panel.html";
  globalThis.chrome = {
    runtime: { id: "test", getURL: () => extensionUrl, onMessage: event("message"), onStartup: event("startup") },
    tabs: {
      query: async () => tab ? [tab] : [],
      get: async () => tab ?? Promise.reject(new Error("Tab closed")),
      onUpdated: event("updated"),
      onActivated: event("activated"),
    },
    storage: { local: {
      get: async () => ({ job: structuredClone(job) }),
      set: async payload => { job = structuredClone(payload.job); },
      setAccessLevel: noop,
    } },
    alarms: {
      create: async (name, options) => { alarm = { name, ...options }; },
      clear: async () => { alarm = null; },
      onAlarm: event("alarm"),
    },
    sidePanel: { setOptions: noop, setPanelBehavior: noop },
    action: { enable: noop, disable: noop },
    scripting: {
      async executeScript({ target, args: [action, input] }) {
        assert.equal(target.tabId, tab?.id);
        let result;
        if (input.account && activeAccount !== input.account) result = { error: "account" };
        else if (action === "status") result = { account: activeAccount };
        else if (action === "list") result = { addresses: reserved.map(email => ({ email })) };
        else if (action === "generate") {
          generateCount++;
          result = generateCount === 2
            ? { error: "rate", retryAt: now + 45 * 60_000 }
            : { email: `alias-${generateCount}@icloud.com` };
        } else if (action === "reserve") {
          reserved.push(input.email);
          result = reserved.length === 1 ? { ok: true } : { error: "network" };
        } else assert.fail("Unexpected action");
        return [{ result }];
      },
    },
  };

  await import("../chrome-extension/worker.mjs");
  const sender = { id: "test", url: extensionUrl };
  const send = (action, extra) => new Promise(resolve =>
    listeners.message({ action, tabId: 1, ...extra }, sender, resolve));
  async function until(condition) {
    for (let attempt = 0; attempt < 80 && !condition(); attempt++) await setImmediate();
    assert.ok(condition(), `Unexpected Scheduler state: ${job?.state}`);
  }
  assert.equal(listeners.message({ action: "start" }, { ...sender, url: tab.url }, assert.fail), undefined);
  assert.deepEqual(await send("start", { kind: "schedule", label: "Test", target: 2, interval: 5 }), { error: "input" });
  assert.deepEqual(await send("start", { kind: "schedule", label: "Test", target: 2, interval: 40 }), { ok: true });
  await until(() => job.state === "cooldown" && alarm?.when === job.nextAt);
  assert.equal(job.results.length, 1);
  assert.equal(job.nextAt, now + 45 * 60_000);

  const next = job.nextAt;
  await send("pause");
  assert.equal(alarm, null);
  await send("resume");
  await until(() => alarm?.when === next);
  alarm = null;
  listeners.startup();
  await until(() => alarm?.when === next);

  now = next;
  const reopened = tab;
  tab = null;
  listeners.alarm({ name: "generation" });
  await until(() => job.state === "waiting" && !alarm);
  assert.equal(generateCount, 2);

  tab = reopened;
  activeAccount = "different-account";
  listeners.updated(tab.id, { status: "complete" }, tab);
  await until(() => job.state === "paused" && job.issue === "account");
  assert.equal(generateCount, 2);
  activeAccount = "alice";
  await send("resume");
  await until(() => job.state === "paused" && job.issue === "network");
  assert.equal(job.pending, "alias-3@icloud.com");
  assert.equal(job.results.length, 1);

  await send("resume");
  await until(() => job.state === "completed");
  assert.equal(job.pending, null);
  assert.deepEqual(job.results.map(row => row.email), reserved);
  assert.equal(generateCount, 3);
});

test("The panel shows Scheduler activity and counts down to the saved retry", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_800_000_000_000 });
  t.after(() => {
    delete globalThis.document;
    delete globalThis.location;
    delete globalThis.window;
    delete globalThis.chrome;
  });
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      dataset: {}, querySelectorAll: () => [], addEventListener() {}, replaceChildren() {},
    });
    return nodes.get(id);
  };
  globalThis.location = { hash: "#scheduler" };
  globalThis.window = { addEventListener() {} };
  globalThis.document = {
    forms: [],
    getElementById: node,
    querySelectorAll: () => [{ hash: "#scheduler", setAttribute() {} }],
  };
  let change;
  globalThis.chrome = {
    storage: {
      local: { get: async () => ({}) },
      onChanged: { addListener: listener => { change = listener; } },
    },
    tabs: { query: async () => [{ id: 1 }] },
    runtime: { sendMessage: async () => ({ ok: true }) },
  };
  await import("../chrome-extension/panel.mjs");

  const update = (state, extra) => change({
    job: { newValue: { kind: "schedule", label: "Test", target: 1, results: [], state, ...extra } },
  }, "local");
  const status = node("scheduler-state");
  const retry = node("scheduler-retry");
  const countdown = node("scheduler-countdown");
  const rateNotice = node("rate-limit-notice");
  assert.equal(status.textContent, "Inactive");
  update("running");
  assert.equal(status.textContent, "Active");
  assert.equal(retry.hidden, true);
  assert.equal(rateNotice.hidden, true);

  update("cooldown", { nextAt: Date.now() + 40 * 60_000 });
  assert.equal(retry.hidden, false);
  assert.equal(rateNotice.hidden, false);
  assert.equal(rateNotice.textContent, "Apple rate limit reached.");
  assert.equal(countdown.textContent, "40m 00s");
  t.mock.timers.tick(1_000);
  assert.equal(countdown.textContent, "39m 59s");
  t.mock.timers.tick(39 * 60_000 + 59_000);
  assert.equal(countdown.textContent, "Due now");

  update("paused", { nextAt: Date.now() + 60_000 });
  assert.equal(status.textContent, "Paused");
  assert.equal(retry.hidden, true);
  assert.equal(rateNotice.hidden, true);
  update("waiting");
  assert.equal(status.textContent, "Waiting for iCloud");
  update("completed");
  assert.equal(status.textContent, "Inactive");
  update("cooldown", { kind: "manual", nextAt: Date.now() + 60_000 });
  assert.equal(status.textContent, "Inactive");
  assert.equal(rateNotice.hidden, false);
  assert.equal(retry.hidden, true);
});
