import { requestInICloud } from "./icloud.mjs";

const site = "https://www.icloud.com/";
const alarmName = "generation";
const panel = "panel.html";
const terminal = new Set(["completed", "stopped"]);
const automatic = new Set(["running", "cooldown", "waiting"]);
const isICloud = tab => !tab?.incognito && Boolean(tab?.url?.startsWith(site));
const isReady = tab => isICloud(tab) && tab.status === "complete" && !tab.discarded && !tab.frozen;
const iCloudTabs = () => chrome.tabs.query({ url: site + "*" });
const getTab = id => chrome.tabs.get(id).catch(() => null);
const load = async () => (await chrome.storage.local.get("job")).job;
const save = job => chrome.storage.local.set({ job });
const arm = when => chrome.alarms.create(alarmName, { when });
const disarm = () => chrome.alarms.clear(alarmName);

// Serialize each address with user commands. Pause/stop take effect between addresses.
let tail = Promise.resolve();
function serial(task) {
  const result = tail.then(task);
  tail = result.catch(() => {});
  return result;
}

async function invoke(tabId, action, input = {}) {
  if (!Number.isInteger(tabId) || !isReady(await getTab(tabId))) return { error: "tab" };
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      func: requestInICloud,
      args: [action, input],
    });
    return frame?.result ?? { error: "network" };
  } catch {
    return { error: isReady(await getTab(tabId)) ? "network" : "tab" };
  }
}

async function failed(job, result) {
  if (result.error === "rate") {
    const nextAt = Math.max(Date.now() + job.interval * 60_000, result.retryAt ?? 0);
    await save({ ...job, state: "cooldown", issue: null, nextAt });
    await arm(nextAt);
  } else {
    const state = result.error === "tab" ? "waiting" : "paused";
    await save({ ...job, state, issue: result.error });
    await disarm();
  }
  return false;
}

async function record(job) {
  const results = [...job.results, { email: job.pending, createdAt: Date.now() }];
  const complete = results.length >= job.target;
  await save({ ...job, results, pending: null, state: complete ? "completed" : "running" });
  if (complete) await disarm();
  return !complete;
}

async function advance() {
  const saved = await load();
  if (!saved || !automatic.has(saved.state)) return false;
  if (saved.nextAt > Date.now()) {
    await arm(saved.nextAt);
    return false;
  }

  await arm(Date.now() + 60_000); // Recover if the worker stops partway through an address.
  const tabs = (await iCloudTabs()).filter(isReady);
  const tab = tabs.find(item => item.active) ?? tabs[0];
  if (!tab) return failed(saved, { error: "tab" });
  let job = { ...saved, state: "running", issue: null, nextAt: 0 };
  if (saved.state !== job.state || saved.nextAt) await save(job);

  const input = { account: job.account, label: job.label };
  if (job.pending) {
    // A lost response can follow a successful reserve. Check iCloud first,
    // and retry the same candidate if needed rather than generating a replacement.
    const listed = await invoke(tab.id, "list", input);
    if (listed.error) return failed(job, listed);
    if (listed.addresses.some(row => row.email === job.pending)) return record(job);
  } else {
    const generated = await invoke(tab.id, "generate", input);
    if (generated.error) return failed(job, generated);
    job = { ...job, pending: generated.email };
    await save(job);
  }
  const reserved = await invoke(tab.id, "reserve", { ...input, email: job.pending });
  if (reserved.error) return failed(job, reserved);
  return record(job);
}

function wake() {
  serial(advance).then(more => {
    if (more) wake();
  }).catch(() => {
    // Job and pending address remain stored. The recovery alarm retries the step.
  });
}

async function command(message) {
  const { action, tabId } = message;
  if (action === "list") return invoke(tabId, action);
  if (action === "status") {
    const session = await invoke(tabId, action);
    return session.error ? session : { ok: true };
  }
  if (!Number.isInteger(tabId) || !isReady(await getTab(tabId))) return { error: "tab" };
  const job = await load();
  const open = job && !terminal.has(job.state);

  if (action === "start") {
    const { kind, target } = message;
    const label = typeof message.label === "string" ? message.label.trim() : "";
    const interval = kind === "schedule" ? message.interval : 30;
    if (!["manual", "schedule"].includes(kind) || !label || label.length > 64 ||
        !Number.isInteger(target) || target < 1 || target > 100 ||
        !Number.isInteger(interval) || interval < 30 || interval > 120) return { error: "input" };
    if (open) return { error: "busy" };
    const session = await invoke(tabId, "status");
    if (session.error) return session;
    // ponytail: one active job per profile. Add job IDs and accounts to the queue if parallel jobs are needed.
    await save({
      kind, label, target, interval, account: session.account,
      state: "running", nextAt: 0, issue: null, pending: null, results: [],
    });
    wake();
  } else if (!open) {
    return { error: "input" };
  } else if (action === "pause" || action === "stop") {
    await save({ ...job, state: action === "pause" ? "paused" : "stopped", issue: null });
    await disarm();
  } else if (action === "resume") {
    if (job.state !== "paused" && job.state !== "waiting") return { error: "input" };
    await save({ ...job, state: job.nextAt > Date.now() ? "cooldown" : "running", issue: null });
    wake();
  } else {
    return { error: "input" };
  }
  return { ok: true };
}

async function configure(tab) {
  const enabled = isICloud(tab);
  await Promise.all([
    chrome.sidePanel.setOptions({ tabId: tab.id, enabled, ...(enabled && { path: panel }) }),
    enabled ? chrome.action.enable(tab.id) : chrome.action.disable(tab.id),
  ]);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!message || typeof message.action !== "string" || sender.id !== chrome.runtime.id ||
      sender.url?.split("#", 1)[0] !== chrome.runtime.getURL(panel)) return;
  const reading = message.action === "status" || message.action === "list";
  (reading ? command(message) : serial(() => command(message)))
    .then(respond, () => respond({ error: "local" }));
  return true;
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === alarmName) wake();
});
chrome.runtime.onStartup.addListener(wake);
chrome.tabs.onUpdated.addListener((id, change, tab) => {
  if (change.url !== undefined || change.status === "loading" || change.status === "complete") {
    void configure(tab).catch(() => {});
  }
  if (isReady(tab) && (change.status === "complete" || change.discarded === false || change.frozen === false)) wake();
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  void getTab(tabId).then(tab => { if (isReady(tab)) wake(); });
});

async function initialize() {
  await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  await chrome.sidePanel.setOptions({ enabled: false });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.action.disable();
  await Promise.allSettled((await iCloudTabs()).map(configure));
}
// Recheck jobs whenever the worker starts, including when Chrome restores a profile.
void initialize().catch(() => {});
wake();
