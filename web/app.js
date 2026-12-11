"use strict";
/* VestFlow — read-only vesting dashboard.
   Vesting mirrors the on-chain linear formula:
   vested = total * clamp((now - start) / (end - start), 0, 1)
   Amounts are kept in lovelace as BigInt to avoid float drift. */

const LOVELACE_PER_ADA = 1000000n;
const DAY = 24 * 60 * 60 * 1000;

const $ = (id) => document.getElementById(id);
const plansEl = $("plans"), statsEl = $("stats"), badgeEl = $("source-badge"),
      emptyEl = $("plans-empty"), toastEl = $("toast");

let plans = [];
let toastTimer = null;

/* ---------- demo data (explicitly labelled in the UI) ---------- */
function demoPlans() {
  const now = Date.now();
  return [
    { id: "demo-alice", label: "Alice — Core Engineer (Demo)",
      beneficiary: "addr_test1qr8demoalice000000000000000000000000000000000000000",
      totalLovelace: 120000n * LOVELACE_PER_ADA,
      startTime: now - 180 * DAY, endTime: now + 540 * DAY, recoveryTime: now + 720 * DAY,
      claimedLovelace: 18000n * LOVELACE_PER_ADA, txHash: "" },
    { id: "demo-bob", label: "Bob — Protocol Designer (Demo)",
      beneficiary: "addr_test1qz9demobob00000000000000000000000000000000000000000",
      totalLovelace: 80000n * LOVELACE_PER_ADA,
      startTime: now + 90 * DAY, endTime: now + 810 * DAY, recoveryTime: now + 990 * DAY,
      claimedLovelace: 0n, txHash: "" },
    { id: "demo-carol", label: "Carol — Advisor (Demo)",
      beneficiary: "addr_test1qpcaroldemo0000000000000000000000000000000000000000",
      totalLovelace: 50000n * LOVELACE_PER_ADA,
      startTime: now - 720 * DAY, endTime: now - 360 * DAY, recoveryTime: now - 30 * DAY,
      claimedLovelace: 42000n * LOVELACE_PER_ADA, txHash: "" },
  ];
}

/* ---------- vesting math ---------- */
function vestedLovelace(plan, now) {
  if (now <= plan.startTime) return 0n;
  if (now >= plan.endTime) return plan.totalLovelace;
  const elapsed = BigInt(Math.floor(now - plan.startTime));
  const duration = BigInt(Math.floor(plan.endTime - plan.startTime));
  return (plan.totalLovelace * elapsed) / duration;
}
function statusOf(plan, now) {
  if (now < plan.startTime) return { key: "cliff", text: "Cliff" };
  if (now < plan.endTime) return { key: "streaming", text: "Streaming" };
  if (now >= plan.recoveryTime && plan.claimedLovelace < plan.totalLovelace)
    return { key: "recoverable", text: "Recoverable" };
  return { key: "fully", text: "Fully vested" };
}

/* ---------- formatting ---------- */
function fmtAda(lovelace) {
  const neg = lovelace < 0n;
  const abs = neg ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const frac = String(abs % LOVELACE_PER_ADA).padStart(6, "0").replace(/0+$/, "");
  const grouped = whole.toLocaleString("en-US");
  return (neg ? "-" : "") + grouped + (frac ? "." + frac : "") + " ADA";
}
function fmtDate(ms) {
  return new Date(ms).toLocaleDateString("en-GB",
    { day: "2-digit", month: "short", year: "numeric" });
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/* ---------- rendering ---------- */
function renderPlans() {
  plansEl.innerHTML = "";
  emptyEl.hidden = plans.length > 0;
  for (const plan of plans) {
    const card = document.createElement("article");
    card.className = "plan";
    card.dataset.planId = plan.id;
    card.innerHTML =
      '<div class="plan-top"><div>' +
        '<div class="plan-label">' + esc(plan.label) + '</div>' +
        '<div class="plan-id">' + esc(plan.id) + '</div>' +
        '<div class="plan-beneficiary">' + esc(plan.beneficiary) + '</div>' +
      '</div><span class="badge" data-field="badge"></span></div>' +
      '<div class="progress"><div class="progress-fill" data-field="fill"></div></div>' +
      '<div class="progress-meta"><span><span class="pct" data-field="pct"></span> vested</span>' +
      '<span data-field="vested"></span></div>' +
      '<div class="plan-nums">' +
        cell("Total", fmtAda(plan.totalLovelace)) +
        cell("Claimable now", "", "claimable") +
        cell("Claimed", fmtAda(plan.claimedLovelace)) +
        cell("Locked", "", "locked") +
      '</div>' +
      '<div class="plan-dates">' +
        '<span>Start <b>' + fmtDate(plan.startTime) + '</b></span>' +
        '<span>End <b>' + fmtDate(plan.endTime) + '</b></span>' +
        '<span>Recovery <b>' + fmtDate(plan.recoveryTime) + '</b></span>' +
      '</div>' +
      (plan.txHash ? '<div class="txhash">tx ' + esc(plan.txHash) + '</div>' : "") +
      '<div class="plan-actions">' +
        '<button type="button" class="btn small primary" data-action="claim">Copy claim command</button>' +
        '<button type="button" class="btn small danger" data-action="cancel">Copy cancel / recover command</button>' +
      '</div>';
    card.querySelector('[data-action="claim"]').addEventListener("click", () =>
      copyCommand("npx tsx src/cli.ts claim --plan " + plan.id, "Claim command copied for " + plan.id));
    card.querySelector('[data-action="cancel"]').addEventListener("click", () =>
      copyCommand("npx tsx src/cli.ts cancel --plan " + plan.id, "Cancel command copied for " + plan.id));
    plansEl.appendChild(card);
  }
  tick();
}
function cell(k, v, field) {
  return '<div class="cell"><div class="v"' + (field ? ' data-field="' + field + '"' : "") +
    '>' + esc(v) + '</div><div class="k">' + esc(k) + '</div></div>';
}

/* Per-second refresh of progress, amounts, badges and summary. */
function tick() {
  const now = Date.now();
  let totalAll = 0n, claimableAll = 0n, claimedAll = 0n;
  for (const plan of plans) {
    const vested = vestedLovelace(plan, now);
    const claimable = vested > plan.claimedLovelace ? vested - plan.claimedLovelace : 0n;
    totalAll += plan.totalLovelace; claimableAll += claimable; claimedAll += plan.claimedLovelace;
    const card = plansEl.querySelector('[data-plan-id="' + CSS.escape(plan.id) + '"]');
    if (!card) continue;
    const pct = plan.totalLovelace === 0n ? 100
      : Number((vested * 10000n) / plan.totalLovelace) / 100;
    const st = statusOf(plan, now);
    const badge = card.querySelector('[data-field="badge"]');
    badge.className = "badge " + st.key; badge.textContent = st.text;
    card.querySelector('[data-field="fill"]').style.width = pct.toFixed(2) + "%";
    card.querySelector('[data-field="pct"]').textContent = pct.toFixed(2) + "%";
    card.querySelector('[data-field="vested"]').textContent =
      fmtAda(vested) + " of " + fmtAda(plan.totalLovelace) + " vested";
    card.querySelector('[data-field="claimable"]').textContent = fmtAda(claimable);
    card.querySelector('[data-field="locked"]').textContent =
      fmtAda(plan.totalLovelace - vested);
  }
  statsEl.innerHTML =
    stat(String(plans.length), "Plans") +
    stat(fmtAda(totalAll), "Total allocated") +
    stat(fmtAda(claimableAll), "Claimable now") +
    stat(fmtAda(claimedAll), "Claimed so far");
}
function stat(num, lbl) {
  return '<div class="stat"><div class="num">' + esc(num) + '</div><div class="lbl">' + esc(lbl) + '</div></div>';
}

/* ---------- clipboard + toast ---------- */
async function copyCommand(text, message) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
  toast(message + " — paste it in your terminal and sign with your wallet.");
}
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 3400);
}

/* ---------- registry import ---------- */
function toLovelace(value, field, i) {
  if (typeof value === "number" && Number.isFinite(value)) value = String(Math.trunc(value));
  if (typeof value !== "string" || !/^\d+$/.test(value.trim()))
    throw new Error("Plan #" + (i + 1) + ": " + field + " must be a non-negative integer (lovelace).");
  return BigInt(value.trim());
}
function toTime(value, field, i) {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0)
    throw new Error("Plan #" + (i + 1) + ": " + field + " must be epoch milliseconds.");
  return n;
}
function parseRegistry(text) {
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new Error("That is not valid JSON. Check for trailing commas or missing quotes and try again."); }
  if (!Array.isArray(data))
    throw new Error("Registry must be a JSON array of plans, e.g. [{ \"id\": \"plan-1\", ... }].");
  if (data.length === 0) throw new Error("Registry array is empty — nothing to import.");
  return data.map((raw, i) => {
    if (!raw || typeof raw !== "object")
      throw new Error("Plan #" + (i + 1) + " is not an object.");
    const plan = {
      id: String(raw.id ?? ("plan-" + (i + 1))),
      label: String(raw.label ?? raw.id ?? ("Plan " + (i + 1))),
      beneficiary: String(raw.beneficiary ?? ""),
      totalLovelace: toLovelace(raw.totalLovelace, "totalLovelace", i),
      startTime: toTime(raw.startTime, "startTime", i),
      endTime: toTime(raw.endTime, "endTime", i),
      recoveryTime: toTime(raw.recoveryTime, "recoveryTime", i),
      claimedLovelace: raw.claimedLovelace === undefined ? 0n
        : toLovelace(raw.claimedLovelace, "claimedLovelace", i),
      txHash: String(raw.txHash ?? ""),
    };
    if (!(plan.startTime < plan.endTime && plan.endTime < plan.recoveryTime))
      throw new Error("Plan #" + (i + 1) + " (" + plan.id + "): expected startTime < endTime < recoveryTime.");
    return plan;
  });
}
function importRegistry(text) {
  const errEl = $("import-error");
  try {
    plans = parseRegistry(text);
    badgeEl.textContent = "Imported registry";
    badgeEl.classList.add("imported");
    errEl.hidden = true;
    renderPlans();
    toast("Imported " + plans.length + " plan(s) from registry.");
  } catch (e) {
    errEl.textContent = "Import failed: " + e.message;
    errEl.hidden = false;
  }
}
$("import-btn").addEventListener("click", () => {
  const text = $("import-text").value.trim();
  if (!text) {
    const errEl = $("import-error");
    errEl.textContent = "Import failed: paste registry JSON first, or choose a file above.";
    errEl.hidden = false;
    return;
  }
  importRegistry(text);
});
$("import-file").addEventListener("change", (ev) => {
  const file = ev.target.files[0];
  if (!file) return;
  file.text().then(importRegistry).catch(() => {
    const errEl = $("import-error");
    errEl.textContent = "Import failed: could not read that file.";
    errEl.hidden = false;
  });
  ev.target.value = "";
});
$("reset-demo-btn").addEventListener("click", () => {
  plans = demoPlans();
  badgeEl.textContent = "Demo data";
  badgeEl.classList.remove("imported");
  $("import-error").hidden = true;
  renderPlans();
  toast("Demo data restored.");
});

/* ---------- create-plan form -> CLI command ---------- */
function isoLocal(value) { return new Date(value).toISOString(); }
$("create-form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const errEl = $("create-error"), box = $("create-cmd-box");
  const fail = (msg) => { errEl.textContent = msg; errEl.hidden = false; box.hidden = true; };
  const beneficiary = $("f-beneficiary").value.trim();
  const ada = Number($("f-ada").value);
  const start = $("f-start").value, end = $("f-end").value,
        recovery = $("f-recovery").value, cliff = $("f-cliff").value;
  if (!beneficiary) return fail("Beneficiary address is required.");
  if (!Number.isFinite(ada) || ada <= 0) return fail("Total amount must be greater than 0 ADA.");
  if (!start || !end || !recovery) return fail("Start, end and recovery dates are all required.");
  const tStart = new Date(start).getTime(), tEnd = new Date(end).getTime(),
        tRecovery = new Date(recovery).getTime();
  if (!(tStart < tEnd)) return fail("Start must be before end.");
  if (!(tEnd < tRecovery)) return fail("End must be before the recovery date.");
  if (cliff) {
    const tCliff = new Date(cliff).getTime();
    if (!(tStart <= tCliff && tCliff <= tEnd))
      return fail("Cliff must fall between start and end.");
  }
  errEl.hidden = true;
  let cmd = "npx tsx src/cli.ts create --beneficiary " + beneficiary +
    " --ada " + ada +
    " --start " + isoLocal(start) +
    " --end " + isoLocal(end) +
    " --recovery " + isoLocal(recovery);
  if (cliff) cmd += " --cliff " + isoLocal(cliff);
  $("create-cmd").textContent = cmd;
  box.hidden = false;
});
$("copy-create-btn").addEventListener("click", () =>
  copyCommand($("create-cmd").textContent, "Create command copied"));

/* ---------- boot ---------- */
plans = demoPlans();
renderPlans();
setInterval(tick, 1000);
