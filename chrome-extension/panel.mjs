const $ = id => document.getElementById(id);
const forms = [...document.forms];
const links = [...document.querySelectorAll("nav a")];
const jobButtons = [...$("job-controls").querySelectorAll("button")];
const dateFormat = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });
const errors = {
  auth: "Sign in to iCloud in this tab, then check your session again.",
  tab: "Reopen www.icloud.com to continue.",
  account: "Sign in to the iCloud account that started this job, then select Resume.",
  unavailable: "Hide My Email is unavailable for this account. Check your iCloud+ subscription.",
  rate: "Apple rate limit reached.",
  network: "The connection to iCloud was interrupted. Check your connection and try again.",
  service: "iCloud returned an unexpected response. Reload iCloud and try again.",
  local: "Chrome could not process the request. Reopen the panel and try again.",
  input: "Check the label, address count, and cooldown.",
  busy: "Finish or stop the current job before starting a new one.",
};
const stateNames = {
  running: "Running",
  cooldown: "Cooling down",
  waiting: "Waiting for iCloud",
  paused: "Paused",
  completed: "Completed",
  stopped: "Stopped",
};
const addressCount = count => `${count} ${count === 1 ? "address" : "addresses"}`;
let page = "generate";
let job;
let jobKnown = false;
let countdownTimer;
let saving = false;
let addresses = [];
let listState = "idle";
let listRequest = 0;

async function send(action, data = {}) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return await chrome.runtime.sendMessage({ ...data, action, tabId: tab?.id }) ?? { error: "local" };
  } catch {
    return { error: "local" };
  }
}

function notice(id, error) {
  const node = $(id);
  const message = error ? errors[error] ?? errors.local : "";
  node.hidden = !error;
  if (node.textContent !== message) node.textContent = message;
}

async function checkSession() {
  const button = $("session");
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Checking…";
  const result = await send("status");
  button.textContent = result.error ? "Check session" : "Session active";
  button.dataset.connected = String(!result.error);
  button.disabled = false;
  notice("session-notice", result.error);
}

async function copy(button, value) {
  try {
    await navigator.clipboard.writeText(value);
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = button.id ? "Copy all" : "Copy"; }, 1_200);
  } catch {
    const message = $("command-notice");
    message.textContent = "Could not copy automatically. Select the address to copy it manually.";
    message.hidden = false;
  }
}

function renderRows(list, rows, cloud) {
  const items = rows.map(row => {
    const li = document.createElement("li");
    const details = document.createElement("div");
    const address = document.createElement("span");
    address.className = "address";
    address.textContent = row.email;
    details.append(address);

    const meta = document.createElement("div");
    meta.className = "address-meta";
    if (cloud) {
      for (const text of [row.label, row.active ? "Active" : "Inactive"].filter(Boolean)) {
        const value = document.createElement("span");
        value.textContent = text;
        meta.append(value);
      }
    }
    if (row.createdAt && Number.isFinite(new Date(row.createdAt).getTime())) {
      const time = document.createElement("time");
      time.dateTime = new Date(row.createdAt).toISOString();
      time.textContent = dateFormat.format(row.createdAt);
      meta.append(time);
    }
    details.append(meta);

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Copy";
    button.setAttribute("aria-label", `Copy ${row.email}`);
    button.addEventListener("click", () => copy(button, row.email));
    li.append(details, button);
    return li;
  });
  list.replaceChildren(...items);
}

function filterAddresses() {
  if (listState !== "ready") return;
  const query = $("search").value.trim().toLowerCase();
  const filter = $("filter").value;
  const shown = addresses.filter(row =>
    (filter === "all" || row.active === (filter === "active")) &&
    (row.email.toLowerCase().includes(query) || row.label.toLowerCase().includes(query)),
  );
  $("address-notice").textContent = shown.length ? addressCount(shown.length)
    : addresses.length ? "No matching addresses." : "No Hide My Email addresses yet.";
  renderRows($("address-list"), shown, true);
}

async function refreshAddresses() {
  const request = ++listRequest;
  listState = "loading";
  $("refresh-list").disabled = true;
  $("address-notice").textContent = "Loading iCloud addresses…";
  $("address-list").replaceChildren();
  const result = await send("list");
  if (request !== listRequest) return;
  $("refresh-list").disabled = false;
  if (result.error) {
    listState = "error";
    $("address-notice").textContent = errors[result.error] ?? errors.local;
    return;
  }
  addresses = result.addresses.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  listState = "ready";
  filterAddresses();
}

function updateCountdown() {
  const seconds = Math.ceil((job.nextAt - Date.now()) / 1_000);
  const label = seconds > 0 ? "Next attempt in" : "Next attempt";
  const value = seconds > 0
    ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`
    : "Due now";
  if ($("scheduler-retry-label").textContent !== label) $("scheduler-retry-label").textContent = label;
  if ($("scheduler-countdown").textContent !== value) $("scheduler-countdown").textContent = value;
}

function renderScheduler() {
  const state = job?.kind === "schedule" ? job.state : "idle";
  const active = state === "running" || state === "cooldown";
  const label = !jobKnown ? "Unknown" : active ? "Active"
    : state === "paused" || state === "waiting" ? stateNames[state] : "Inactive";
  const badge = $("scheduler-state");
  badge.dataset.state = state;
  if (badge.textContent !== label) badge.textContent = label;

  const showCountdown = page === "scheduler" && state === "cooldown" && Number.isFinite(job.nextAt);
  $("scheduler-retry").hidden = !showCountdown;
  if (showCountdown) {
    updateCountdown();
    countdownTimer ??= setInterval(updateCountdown, 1_000);
  } else {
    clearInterval(countdownTimer);
    countdownTimer = undefined;
  }
  return showCountdown;
}

function renderJob() {
  const showCountdown = renderScheduler();
  notice("rate-limit-notice", page !== "addresses" && job?.state === "cooldown" ? "rate" : null);
  const open = job && job.state !== "completed" && job.state !== "stopped";
  for (const form of forms) form.elements[0].disabled = saving || Boolean(open);
  const show = job && page !== "addresses" && (open || (page === "scheduler") === (job.kind === "schedule"));
  $("job").hidden = !show;
  if (!show) return;

  $("job-title").textContent = job.kind === "schedule" ? "Scheduler progress" : "Generation progress";
  $("job-state").textContent = stateNames[job.state];
  $("job-label").textContent = job.label;
  const total = job.results.length;
  $("job-count").textContent = `${total} / ${addressCount(job.target)}`;
  $("job-progress").max = job.target;
  $("job-progress").value = total;
  const detail = job.state === "cooldown" && !showCountdown && Number.isFinite(job.nextAt)
    ? `Next attempt around ${dateFormat.format(job.nextAt)}.`
    : job.issue === "auth" ? "Sign in to iCloud again, then select Resume." : errors[job.issue];
  $("job-detail").textContent = detail ?? "";
  $("job-detail").hidden = !detail;
  for (const button of jobButtons) {
    button.hidden = !open || (button.dataset.action === "pause" && ["paused", "waiting"].includes(job.state)) ||
      (button.dataset.action === "resume" && !["paused", "waiting"].includes(job.state));
    button.disabled = saving;
  }
  $("job-controls").hidden = !open;
  $("job-results").hidden = total === 0;
  renderRows($("job-list"), [...job.results].reverse(), false);
}

async function submit(action, data) {
  saving = true;
  renderJob();
  notice("command-notice");
  const result = await send(action, data);
  notice("command-notice", result.error);
  saving = false;
  renderJob();
}

for (const form of forms) {
  form.addEventListener("submit", event => {
    event.preventDefault();
    const data = new FormData(form);
    submit("start", {
      kind: form.dataset.kind,
      label: data.get("label"),
      target: Number(data.get("target")),
      interval: Number(data.get("interval")),
    });
  });
}
for (const button of jobButtons) {
  button.addEventListener("click", () => {
    const action = button.dataset.action;
    if (action !== "stop" || confirm("Stop generating addresses for this job?")) submit(action);
  });
}
$("copy-results").addEventListener("click", () => {
  copy($("copy-results"), job.results.map(row => row.email).join("\n"));
});
$("session").addEventListener("click", checkSession);
$("refresh-list").addEventListener("click", refreshAddresses);
$("search").addEventListener("input", filterAddresses);
$("filter").addEventListener("change", filterAddresses);

function navigate() {
  const hash = location.hash || "#generate";
  page = links.some(link => link.hash === hash) ? hash.slice(1) : "generate";
  for (const link of links) {
    const active = link.hash === `#${page}`;
    link.setAttribute("aria-current", active ? "page" : "false");
    $(link.hash.slice(1)).hidden = !active;
  }
  notice("command-notice");
  renderJob();
  if (page === "addresses") void refreshAddresses();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.job) return;
  job = changes.job.newValue;
  jobKnown = true;
  renderJob();
  if (page === "addresses" && job?.results.length > (changes.job.oldValue?.results.length ?? 0)) {
    void refreshAddresses();
  }
});
window.addEventListener("hashchange", navigate);
window.addEventListener("focus", checkSession);
try {
  const saved = await chrome.storage.local.get("job");
  if (!jobKnown) job = saved.job;
  jobKnown = true;
} catch {
  notice("session-notice", "local");
}
navigate();
void checkSession();
