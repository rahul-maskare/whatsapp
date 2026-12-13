"use strict";
/* Channel Questions: static version. Data lives in localStorage; scheduler runs while this tab is open. */

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const KEY_Q = "wadq:questions", KEY_S = "wadq:settings";
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };

const defaults = () => ({
  apiUrl: "https://gate.whapi.cloud", token: "", channelId: "",
  sendTime: "09:00", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  paused: false, lastRunDate: null, mode: "assist", channelLink: "https://whatsapp.com/channel/0029VbEZW8I0rGiMyFg03U1w", dueId: null,
});
let questions = load(KEY_Q, []);
let settings = { ...defaults(), ...load(KEY_S, {}) };
let filter = "ALL";
const inFlight = new Set();

const saveQ = () => localStorage.setItem(KEY_Q, JSON.stringify(questions));
const saveS = () => localStorage.setItem(KEY_S, JSON.stringify(settings));
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));

/* ---------- time helpers ---------- */
function localParts(date, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}
function addDays(ymd, n) { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function to12h(t) { const [h, m] = t.split(":").map(Number); return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`; }
const today = () => localParts(new Date(), settings.timezone).date;

function nextRun() {
  if (settings.paused) return ["Paused", "Automation is switched off"];
  const now = localParts(new Date(), settings.timezone);
  if (settings.lastRunDate === now.date) return [`Tomorrow, ${to12h(settings.sendTime)}`, settings.timezone];
  if (now.time >= settings.sendTime) return ["Due now", "Goes out on the next check"];
  return [`Today, ${to12h(settings.sendTime)}`, settings.timezone];
}

/* ---------- toasts ---------- */
function toast(msg, kind = "") {
  const t = document.createElement("div");
  t.className = "toast " + kind; t.textContent = msg;
  $("#toasts").append(t);
  setTimeout(() => t.remove(), kind === "error" ? 7000 : 3500);
}

/* ---------- validation ---------- */
function validate(q) {
  if (!q.content.trim()) return "Question text is required.";
  if (q.type === "TEXT") return q.content.length > 1000 ? "Questions are limited to 1000 characters." : null;
  if (q.content.length > 255) return "Poll questions are limited to 255 characters.";
  const o = q.pollOptions;
  if (o.length < 2 || o.length > 12) return "Polls need 2 to 12 options.";
  if (o.some((x) => x.length > 100)) return "Poll options are limited to 100 characters.";
  if (new Set(o.map((x) => x.toLowerCase())).size !== o.length) return "Poll options must be unique.";
  return null;
}
function makeQuestion(d) {
  const poll = d.type === "POLL";
  return {
    id: uuid(), content: d.content.trim(), type: poll ? "POLL" : "TEXT",
    pollOptions: poll ? d.pollOptions.map((s) => s.trim()).filter(Boolean) : null,
    allowMultipleAnswers: poll && !!d.allowMultipleAnswers, scheduledDate: d.scheduledDate || null,
    status: "PENDING", sentAt: null, errorMessage: null, createdAt: new Date().toISOString(),
  };
}

/* ---------- WhatsApp API ---------- */
async function wa(path, opts = {}) {
  const base = settings.apiUrl.trim().replace(/\/+$/, "");
  if (!base) throw new Error("Set the API URL in Schedule.");
  if (!settings.token) throw new Error("Set the API token in Schedule.");
  let res;
  try {
    res = await fetch(base + path, {
      ...opts,
      headers: { Accept: "application/json", Authorization: "Bearer " + settings.token, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
    });
  } catch {
    throw new Error("Request blocked or failed. Check the API URL and your connection. If the provider doesn't allow browser (CORS) requests, see the README note.");
  }
  const raw = await res.text(); let data = raw;
  try { data = raw ? JSON.parse(raw) : null; } catch {}
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${(typeof data === "object" && data ? JSON.stringify(data.error ?? data) : String(data)).slice(0, 300)}`);
  return data;
}
function sendToChannel(q) {
  if (!settings.channelId) throw new Error("Set the Channel ID in Schedule.");
  return q.type === "POLL"
    ? wa("/messages/poll", { method: "POST", body: JSON.stringify({ to: settings.channelId, title: q.content, options: q.pollOptions, count: q.allowMultipleAnswers ? 0 : 1 }) })
    : wa("/messages/text", { method: "POST", body: JSON.stringify({ to: settings.channelId, body: q.content }) });
}

/* ---------- queue logic ---------- */
function pickNext(day) {
  const pending = questions.filter((q) => q.status === "PENDING" && !inFlight.has(q.id));
  return pending.find((q) => q.scheduledDate === day) || pending.find((q) => !q.scheduledDate || q.scheduledDate < day) || null;
}
async function dispatch(q) {
  if (inFlight.has(q.id)) return { ok: false, error: "Already sending." };
  inFlight.add(q.id);
  try {
    await sendToChannel(q);
    q.status = "SENT"; q.sentAt = new Date().toISOString(); q.errorMessage = null;
    return { ok: true };
  } catch (e) {
    q.status = "FAILED"; q.sentAt = null; q.errorMessage = String(e.message || e).slice(0, 500);
    return { ok: false, error: q.errorMessage };
  } finally { inFlight.delete(q.id); saveQ(); render(); }
}

/* Idempotent scheduler tick: at most one post per local day, after the post time. */
async function tick() {
  const run = async () => {
    questions = load(KEY_Q, questions); settings = { ...settings, ...load(KEY_S, {}) };
    if (settings.paused) return;
    const now = localParts(new Date(), settings.timezone);
    if (settings.lastRunDate === now.date || now.time < settings.sendTime) return;
    const prev = settings.lastRunDate;
    settings.lastRunDate = now.date; saveS();
    const q = pickNext(now.date);
    if (!q) { settings.lastRunDate = prev; saveS(); return; }
    if (settings.mode === "assist") { settings.dueId = q.id; saveS(); notifyDue(q); return; }
    const r = await dispatch(q);
    toast(r.ok ? "Daily question sent to your channel." : "Daily send failed: " + r.error, r.ok ? "success" : "error");
  };
  if (navigator.locks) await navigator.locks.request("wadq-tick", { ifAvailable: true }, (l) => (l ? run() : null));
  else await run();
  render();
}

/* ---------- official-app (assisted) mode ---------- */
function notifyDue(q) {
  toast("Time to post today's question.", "success");
  if ("Notification" in window && Notification.permission === "granted") new Notification("Time to post today's question", { body: q.content.slice(0, 120) });
}
async function copyText(t) { try { await navigator.clipboard.writeText(t); toast("Copied.", "success"); } catch { toast("Couldn't copy. Select the text manually.", "error"); } }
function renderDue() {
  const el = $("#dueCard"), q = questions.find((x) => x.id === settings.dueId && x.status === "PENDING");
  if (settings.mode !== "assist" || !q) { el.innerHTML = ""; document.title = "Channel Questions"; return; }
  document.title = "● Post due · Channel Questions";
  const poll = q.type === "POLL";
  el.innerHTML = `<div class="card due"><h2>Ready to post</h2>
    <p class="muted small">Copy it, open your channel in WhatsApp, post it, then press "I posted it".${poll ? " Create it as a poll from the attach menu: paste the question, then each option." : ""}</p>
    ${bubble(q.type, q.content, q.pollOptions || [], q.allowMultipleAnswers)}
    <div class="row"><button class="btn primary" data-due="copy">Copy question</button>
    ${poll ? '<button class="btn" data-due="opts">Copy options</button>' : ""}
    <a class="btn" href="${esc(settings.channelLink)}" target="_blank" rel="noopener">Open channel</a>
    <button class="btn" data-due="done">I posted it</button><button class="btn" data-due="skip">Skip today</button></div></div>`;
}
$("#dueCard").addEventListener("click", (e) => {
  const b = e.target.closest("[data-due]"); if (!b) return;
  const q = questions.find((x) => x.id === settings.dueId); if (!q) return;
  const a = b.dataset.due;
  if (a === "copy") copyText(q.content);
  if (a === "opts") copyText((q.pollOptions || []).join("\n"));
  if (a === "done") { q.status = "SENT"; q.sentAt = new Date().toISOString(); q.errorMessage = null; settings.dueId = null; settings.lastRunDate = today(); saveQ(); saveS(); render(); toast("Marked as posted.", "success"); }
  if (a === "skip") { settings.dueId = null; settings.lastRunDate = today(); saveS(); render(); toast("Skipped for today. The question stays in the queue."); }
});

/* ---------- previews & question form ---------- */
function bubble(type, content, opts = [], multi = false) {
  const o = opts.length ? opts : ["Option 1", "Option 2"];
  return `<div class="chat"><div class="bubble ${multi ? "multi" : ""}">
    ${type === "POLL" ? '<div class="tag">Poll</div>' : ""}
    <p>${content.trim() ? esc(content) : '<span class="muted">Your question appears here…</span>'}</p>
    ${type === "POLL" ? `<div class="sub" style="margin-top:6px">${multi ? "Select one or more" : "Select one"}</div><ul>${o.map((x) => `<li><i></i><span>${esc(x) || "…"}</span></li>`).join("")}</ul>` : ""}
  </div></div>`;
}

function mountForm(el, init, label, onSubmit, reset) {
  const d = { content: "", type: "TEXT", pollOptions: ["", ""], allowMultipleAnswers: false, scheduledDate: "", ...init };
  if (d.pollOptions.length < 2) d.pollOptions = ["", ""];
  el.innerHTML = `<form novalidate>
    <div class="seg" role="group" aria-label="Question type"><button type="button" data-t="TEXT">Plain text</button><button type="button" data-t="POLL">Poll</button></div>
    <label><span class="lbl"></span><textarea name="content" required></textarea></label><div class="count"></div>
    <div class="poll-only"><div class="opts"></div>
      <button type="button" class="btn sm add">Add option</button>
      <label class="switch-row" style="margin-top:12px"><span>Allow multiple answers</span><input type="checkbox" name="multi" role="switch"></label></div>
    <label>Post on a specific date (optional)<input type="date" name="date"></label>
    <div class="prev"></div>
    <button class="btn primary" style="width:100%">${esc(label)}</button></form>`;
  const f = $("form", el), ta = f.content, opts = $(".opts", f);
  ta.value = d.content; f.multi.checked = d.allowMultipleAnswers; f.date.value = d.scheduledDate || "";
  const drawOpts = () => {
    opts.innerHTML = d.pollOptions.map((v, i) => `<div class="opt"><input aria-label="Option ${i + 1}" maxlength="100" placeholder="Option ${i + 1}" value="${esc(v)}" data-i="${i}">
      <button type="button" class="icon" data-rm="${i}" aria-label="Remove option ${i + 1}" ${d.pollOptions.length <= 2 ? "disabled" : ""}>✕</button></div>`).join("");
    $(".add", f).disabled = d.pollOptions.length >= 12;
  };
  const sync = () => {
    const poll = d.type === "POLL";
    f.querySelectorAll(".seg button").forEach((b) => b.setAttribute("aria-pressed", b.dataset.t === d.type));
    $(".lbl", f).textContent = poll ? "Poll question" : "Question";
    $(".poll-only", f).hidden = !poll;
    ta.maxLength = poll ? 255 : 1000; ta.placeholder = poll ? "Which would you rather…?" : "What's one thing you learned this week?";
    $(".count", f).textContent = `${ta.value.length}/${ta.maxLength}`;
    $(".prev", f).innerHTML = bubble(d.type, d.content, d.pollOptions.filter((x) => x.trim()), d.allowMultipleAnswers);
  };
  f.addEventListener("click", (e) => {
    const t = e.target.closest("[data-t]"), rm = e.target.closest("[data-rm]");
    if (t) { d.type = t.dataset.t; sync(); }
    if (rm) { d.pollOptions.splice(+rm.dataset.rm, 1); drawOpts(); sync(); }
    if (e.target.closest(".add")) { d.pollOptions.push(""); drawOpts(); sync(); $$last(opts)?.focus(); }
  });
  f.addEventListener("input", (e) => {
    if (e.target === ta) d.content = ta.value;
    else if (e.target.dataset.i) d.pollOptions[+e.target.dataset.i] = e.target.value;
    else if (e.target === f.multi) d.allowMultipleAnswers = f.multi.checked;
    else if (e.target === f.date) d.scheduledDate = f.date.value;
    sync();
  });
  f.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = makeQuestion(d), err = validate(q);
    if (err) return toast(err, "error");
    onSubmit(q);
    if (reset) mountForm(el, {}, label, onSubmit, reset);
  });
  drawOpts(); sync();
}
const $$last = (c) => c.querySelector(".opt:last-child input");

/* ---------- rendering ---------- */
function render() {
  const count = (s) => questions.filter((q) => q.status === s).length;
  const day = today(), weekStart = addDays(day, -6);
  const sentDays = questions.filter((q) => q.status === "SENT" && q.sentAt).map((q) => localParts(new Date(q.sentAt), settings.timezone).date);
  const [nl, ns] = nextRun();
  const failed = count("FAILED");
  $("#stats").innerHTML = [
    ["In the queue", count("PENDING"), "Pending questions", ""],
    ["Sent", `${sentDays.filter((d) => d === day).length} today`, `${sentDays.filter((d) => d >= weekStart).length} in the last 7 days`, ""],
    ["Failed", failed, failed ? "Retry them on Questions" : "All clear", failed ? "bad" : ""],
    ["Next post", nl, ns, ""],
  ].map(([a, b, c, k]) => `<div class="stat ${k}"><small>${a}</small><div class="n">${esc(b)}</div><small>${esc(c)}</small></div>`).join("");

  const nxt = questions.find((q) => q.status === "PENDING");
  $("#upNext").innerHTML = nxt ? `<div style="max-width:420px">${bubble(nxt.type, nxt.content, nxt.pollOptions || [], nxt.allowMultipleAnswers)}</div>`
    : `<p class="muted">Your queue is empty, so nothing will be posted.</p>`;

  const assist = settings.mode === "assist";
  const ready = assist || (settings.apiUrl && settings.token && settings.channelId);
  $("#sendNow").textContent = assist ? "Prepare next question now" : "Send next question now";
  renderDue();
  const n = $("#notice");
  n.hidden = !!ready;
  n.innerHTML = 'WhatsApp isn\'t connected yet. Add your API URL, token and channel ID under <strong>Schedule</strong>.';
  $("#sendNow").disabled = !ready || !count("PENDING");

  /* questions table */
  const all = { ALL: questions.length, PENDING: count("PENDING"), SENT: count("SENT"), FAILED: count("FAILED") };
  $("#filters").innerHTML = Object.keys(all).map((f) => `<button role="tab" data-f="${f}" aria-selected="${filter === f}">${f === "ALL" ? "All" : f[0] + f.slice(1).toLowerCase()} ${all[f]}</button>`).join("");
  let rows = questions.filter((q) => filter === "ALL" || q.status === filter);
  if (filter === "SENT") rows = [...rows].sort((a, b) => b.sentAt.localeCompare(a.sentAt));
  $("#qTable").innerHTML = !rows.length ? `<div class="empty">${filter === "ALL" ? "No questions yet. Add one on the left or import a file." : "Nothing here."}</div>` :
    `<div class="tablewrap"><table><thead><tr><th>Question</th><th>Status</th><th>When</th><th></th></tr></thead><tbody>${rows.map((q) => `
    <tr><td><div class="q">${esc(q.content)}</div>
      ${q.type === "POLL" ? `<div class="sub">📊 ${q.pollOptions.map(esc).join(" · ")}${q.allowMultipleAnswers ? " (multiple answers)" : ""}</div>` : ""}
      ${q.status === "FAILED" && q.errorMessage ? `<div class="err">${esc(q.errorMessage)}</div>` : ""}</td>
    <td><span class="badge b-${q.status}">${q.status[0] + q.status.slice(1).toLowerCase()}</span></td>
    <td class="sub">${q.status === "SENT" && q.sentAt ? "Sent " + new Date(q.sentAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : q.scheduledDate ? "Scheduled " + esc(q.scheduledDate) : "Queue order"}</td>
    <td class="act" data-id="${q.id}">
      ${q.status === "PENDING" ? '<button class="icon" data-act="up" aria-label="Move up">↑</button><button class="icon" data-act="down" aria-label="Move down">↓</button>' : ""}
      ${q.status === "FAILED" ? '<button class="icon" data-act="retry" aria-label="Retry sending">⟳</button>' : ""}
      ${q.status !== "SENT" ? '<button class="icon" data-act="edit" aria-label="Edit">✎</button>' : ""}
      <button class="icon" data-act="del" aria-label="Delete">🗑</button></td></tr>`).join("")}</tbody></table></div>`;
}

/* ---------- actions ---------- */
$("#qTable").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const id = b.closest("[data-id]").dataset.id, i = questions.findIndex((q) => q.id === id), q = questions[i], act = b.dataset.act;
  if (act === "up" || act === "down") {
    const pend = questions.map((x, idx) => [x, idx]).filter(([x]) => x.status === "PENDING").map(([, idx]) => idx);
    const p = pend.indexOf(i), j = pend[act === "up" ? p - 1 : p + 1];
    if (j !== undefined) { [questions[i], questions[j]] = [questions[j], questions[i]]; saveQ(); render(); }
  } else if (act === "del") {
    if (confirm("Delete this question? This can't be undone.")) { questions.splice(i, 1); saveQ(); render(); toast("Question deleted."); }
  } else if (act === "retry") {
    const r = await dispatch(q); toast(r.ok ? "Question sent." : r.error, r.ok ? "success" : "error");
  } else if (act === "edit") {
    mountForm($("#editForm"), { content: q.content, type: q.type, pollOptions: q.pollOptions || [], allowMultipleAnswers: q.allowMultipleAnswers, scheduledDate: q.scheduledDate },
      q.status === "FAILED" ? "Save and re-queue" : "Save changes", (n) => {
        Object.assign(q, { ...n, id: q.id, createdAt: q.createdAt }); saveQ(); render(); $("#editDlg").close(); toast("Question updated.", "success");
      });
    $("#editDlg").showModal();
  }
});
$("#filters").addEventListener("click", (e) => { const b = e.target.closest("[data-f]"); if (b) { filter = b.dataset.f; render(); } });

$("#sendNow").onclick = async () => {
  if (settings.mode === "assist") {
    const p = pickNext(today());
    if (!p) return toast("No pending question is ready.");
    settings.dueId = p.id; saveS(); render(); return;
  }
  if (!confirm("This posts the next question to your live WhatsApp Channel now. Continue?")) return;
  const q = pickNext(today());
  if (!q) return toast("No pending question is ready to send.");
  const btn = $("#sendNow"); btn.disabled = true;
  const r = await dispatch(q);
  toast(r.ok ? "Question sent to your channel." : r.error, r.ok ? "success" : "error"); render();
};

$("#findChannel").onclick = async () => {
  const box = $("#channelList"); box.innerHTML = '<p class="muted">Loading channels from WhatsApp…</p>';
  $("#channelDlg").showModal();
  try {
    const data = await wa("/newsletters?count=100");
    const list = (data?.newsletters ?? data?.channels ?? (Array.isArray(data) ? data : [])).filter((c) => c?.id);
    box.innerHTML = list.length ? list.map((c) => `<div class="chan"><div><strong>${esc(c.name ?? c.title ?? "(unnamed channel)")}</strong><br><code>${esc(c.id)}</code></div>
      <div class="row"><button class="btn sm" data-copy="${esc(c.id)}">Copy</button><button class="btn sm primary" data-use="${esc(c.id)}">Use this</button></div></div>`).join("")
      : '<p class="muted">No channels found for this number. Create a channel in WhatsApp first.</p>';
  } catch (e) { box.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
};
$("#channelList").addEventListener("click", async (e) => {
  const c = e.target.closest("[data-copy]"), u = e.target.closest("[data-use]");
  if (c) { try { await navigator.clipboard.writeText(c.dataset.copy); toast("Copied.", "success"); } catch { toast("Couldn't copy. Select the ID manually.", "error"); } }
  if (u) { settings.channelId = u.dataset.use; saveS(); fillSettings(); render(); $("#channelDlg").close(); toast("Channel ID saved.", "success"); }
});

/* ---------- settings ---------- */
function fillSettings() {
  $("#apiUrl").value = settings.apiUrl; $("#token").value = settings.token; $("#channelId").value = settings.channelId;
  $("#sendTime").value = settings.sendTime; $("#mode").value = settings.mode; $("#channelLink").value = settings.channelLink; modeUI(); $("#running").checked = !settings.paused; runLabel();
}
function modeUI() {
  const a = $("#mode").value === "assist";
  $("#apiFields").hidden = a; $("#connNote").hidden = !a; $("#checkConn").hidden = a;
}
$("#mode").onchange = modeUI;
$("#notifyBtn").onclick = async () => {
  if (!("Notification" in window)) return toast("This browser doesn't support notifications.", "error");
  const p = await Notification.requestPermission();
  toast(p === "granted" ? "Notifications enabled." : "Notifications are blocked in your browser settings.", p === "granted" ? "success" : "error");
};
function runLabel() {
  $("#runLabel").textContent = "Automation " + (settings.paused ? "paused" : "running");
  $("#runHint").textContent = settings.paused ? "Nothing is posted until you resume." : "The next question goes out at the time below.";
}
const zones = Intl.supportedValuesOf ? Intl.supportedValuesOf("timeZone") : [];
$("#timezone").innerHTML = [...new Set(["UTC", settings.timezone, ...zones])].map((z) => `<option ${z === settings.timezone ? "selected" : ""}>${esc(z)}</option>`).join("");
$("#running").onchange = (e) => { settings.paused = !e.target.checked; saveS(); runLabel(); render(); toast(settings.paused ? "Automation paused." : "Automation resumed.", "success"); };
$("#settingsForm").onsubmit = (e) => {
  e.preventDefault();
  Object.assign(settings, { mode: $("#mode").value, channelLink: $("#channelLink").value.trim(), apiUrl: $("#apiUrl").value.trim(), token: $("#token").value.trim(), channelId: $("#channelId").value.trim(), sendTime: $("#sendTime").value, timezone: $("#timezone").value });
  saveS(); render(); toast("Settings saved.", "success");
};
$("#checkConn").onclick = async () => {
  Object.assign(settings, { apiUrl: $("#apiUrl").value.trim(), token: $("#token").value.trim(), channelId: $("#channelId").value.trim() }); saveS();
  const out = $("#connResult"), row = (ok, t, m) => `<li><span class="${ok ? "ok" : "no"}">${ok ? "✓" : "✗"}</span><div><strong>${esc(t)}</strong><div class="small muted">${esc(m)}</div></div></li>`;
  out.innerHTML = '<li class="muted">Checking…</li>';
  let html = "", apiOk = false;
  try { await wa("/health"); apiOk = true; html += row(true, "API token", "API reachable and token accepted."); }
  catch (e) { if (/ 404:/.test(e.message)) { apiOk = true; html += row(true, "API token", "API reachable (no health endpoint)."); } else html += row(false, "API token", e.message); }
  if (!settings.channelId) html += row(false, "Channel ID", "Enter a channel ID (120363…@newsletter).");
  else if (!apiOk) html += row(false, "Channel ID", "Fix the API connection first.");
  else try { const c = await wa("/newsletters/" + encodeURIComponent(settings.channelId)); html += row(true, "Channel" + (c?.name ? ": " + c.name : ""), "Channel found."); }
  catch (e) { html += row(false, "Channel ID", e.message); }
  out.innerHTML = html;
};

/* ---------- import / export ---------- */
function parseCsv(input) {
  const t = input.replace(/^\uFEFF/, ""), rows = []; let row = [], f = "", qd = false;
  const push = () => { row.push(f); f = ""; if (row.some((c) => c.trim())) rows.push(row); row = []; };
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (qd) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else qd = false; } else f += c; }
    else if (c === '"') qd = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && t[i + 1] === "\n") i++; push(); }
    else f += c;
  }
  push(); return rows;
}
function normalize(r) {
  const optsRaw = r.pollOptions ?? r.options;
  const opts = (Array.isArray(optsRaw) ? optsRaw : String(optsRaw ?? "").split("|")).map((s) => String(s).trim()).filter(Boolean);
  const tr = String(r.type ?? "").trim().toUpperCase(), type = tr === "POLL" || tr === "TEXT" ? tr : opts.length ? "POLL" : "TEXT";
  const m = r.allowMultipleAnswers ?? r.multiple;
  return { content: String(r.content ?? r.question ?? "").trim(), type, pollOptions: opts, allowMultipleAnswers: m === true || /^(true|1|yes|y)$/i.test(String(m ?? "")), scheduledDate: String(r.scheduledDate ?? r.date ?? "").trim().slice(0, 10) };
}
function parseImport(text) {
  const t = text.trim(); let recs;
  if (t.startsWith("[") || t.startsWith("{")) {
    const d = JSON.parse(t); recs = Array.isArray(d) ? d : d.questions;
    if (!Array.isArray(recs)) throw new Error("JSON must be an array of questions.");
  } else {
    const [h, ...body] = parseCsv(t); if (!h) throw new Error("The file is empty.");
    const keys = h.map((x) => x.trim().toLowerCase());
    if (!keys.includes("content") && !keys.includes("question")) throw new Error('CSV needs a header row with a "content" column.');
    recs = body.map((c) => Object.fromEntries(keys.map((k, i) => [k, c[i] ?? ""])));
  }
  if (recs.length > 500) throw new Error("Import is limited to 500 questions at a time.");
  const ok = [], errors = [];
  recs.forEach((r, i) => {
    const q = makeQuestion(normalize(r || {})), err = validate(q) || (q.scheduledDate && !/^\d{4}-\d{2}-\d{2}$/.test(q.scheduledDate) ? "Date must be YYYY-MM-DD." : null);
    err ? errors.push({ row: i + 1, message: err }) : ok.push(q);
  });
  return { ok, errors };
}
$("#openImport").onclick = () => { $("#importResult").innerHTML = ""; $("#importDlg").showModal(); };
$("#importFile").onchange = async (e) => { const f = e.target.files[0]; if (f) $("#importText").value = await f.text(); };
$("#runImport").onclick = () => {
  try {
    const { ok, errors } = parseImport($("#importText").value);
    questions.push(...ok); saveQ(); render();
    $("#importResult").innerHTML = `<p><strong>${ok.length} imported${errors.length ? `, ${errors.length} skipped` : ""}.</strong></p>` + (errors.length ? `<ul class="err">${errors.map((x) => `<li>Row ${x.row}: ${esc(x.message)}</li>`).join("")}</ul>` : "");
    if (ok.length) toast(`Imported ${ok.length} question${ok.length === 1 ? "" : "s"}.`, "success");
  } catch (e) { toast(e.message, "error"); }
};
function download(name, text, type) { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); URL.revokeObjectURL(a.href); }
$("#sampleCsv").onclick = (e) => { e.preventDefault(); download("questions.csv", 'content,type,options,allowMultipleAnswers,scheduledDate\n"What are you grateful for today?",TEXT,,,\n"Favourite season?",POLL,Spring|Summer|Autumn|Winter,false,\n"Pick all you use daily",POLL,Phone|Laptop|Tablet,true,2026-12-25\n', "text/csv"); };
$("#sampleJson").onclick = (e) => { e.preventDefault(); download("questions.json", JSON.stringify([{ content: "What are you grateful for today?", type: "TEXT" }, { content: "Favourite season?", type: "POLL", pollOptions: ["Spring", "Summer", "Autumn", "Winter"], allowMultipleAnswers: false }], null, 2), "application/json"); };
$("#exportQ").onclick = () => download("questions-backup.json", JSON.stringify(questions.map((q) => ({ content: q.content, type: q.type, pollOptions: q.pollOptions, allowMultipleAnswers: q.allowMultipleAnswers, scheduledDate: q.scheduledDate })), null, 2), "application/json");

/* ---------- navigation & boot ---------- */
document.querySelectorAll("dialog [data-close]").forEach((b) => (b.onclick = () => b.closest("dialog").close()));
function show(view) {
  document.querySelectorAll(".view").forEach((v) => (v.hidden = v.id !== "view-" + view));
  document.querySelectorAll("#nav button").forEach((b) => b.dataset.view === view ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current"));
  location.hash = view;
}
$("#nav").addEventListener("click", (e) => { const b = e.target.closest("[data-view]"); if (b) show(b.dataset.view); });
window.addEventListener("storage", () => { questions = load(KEY_Q, []); settings = { ...settings, ...load(KEY_S, {}) }; render(); });

mountForm($("#addForm"), {}, "Add to queue", (q) => { questions.push(q); saveQ(); render(); toast("Added to the queue.", "success"); }, true);
fillSettings(); render();
show(["dashboard", "questions", "settings"].includes(location.hash.slice(1)) ? location.hash.slice(1) : "dashboard");
setInterval(tick, 30000); tick();
setInterval(render, 60000);
