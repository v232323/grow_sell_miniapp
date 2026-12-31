// "Come back" reminders: local notifications on iOS, sent by the phone itself.
//
// The player turns them on in our own dialog (after the second building or
// upgrade, once the tutorial is over) or in settings; the system prompt appears
// only after a yes, because iOS shows it once ever. "Not now" is asked again
// after 3 days and for the last time after 14 more (remindplan.js). When iOS
// itself refuses notifications, the dialog leads to iPhone Settings.
// Every launch and every return pushes the series forward, so somebody who
// plays never gets one, and after a week of silence the reminders stop.
//
// What the player chose goes to the server (/api/remind) as a few sparse events:
// remind_ask, remind_answer, remind_perm, remind_state (at most one a day unless
// it changes), remind_open.
//
// Telegram and the browser have no local notifications: everything is a no-op.

import { PLATFORM } from "./platform.js";
import { storageKey } from "./profile.js";
import { t } from "./i18n.js";
import { reportReminders } from "./backend.js";
import { NEVER, askedOnce, due } from "./remindplan.js";

const KEY = storageKey("gs_reminders"); // "on" | "off"; missing = never decided
const ASK_KEY = storageKey("gs_reminders_ask"); // { n, last }
const STATE_KEY = storageKey("gs_reminders_state"); // last reported state and its day
const SETTINGS_KEY = storageKey("gs_reminders_settings"); // sent to iPhone Settings, not back yet
const BUYS_KEY = storageKey("gs_reminders_buys");
const QUEUE_KEY = storageKey("gs_reminders_queue"); // events not accepted by the server yet
const SERIES = [{ id: 201, days: 1 }, { id: 202, days: 3 }, { id: 203, days: 7 }];
const ids = { notifications: SERIES.map(({ id }) => ({ id })) };
let ended = false; // the account was deleted: nothing more is stored or sent

function plugin() {
  if (PLATFORM !== "ios" || ended) return null;
  const cap = window.Capacitor;
  if (!cap) return null;
  if (cap.Plugins && cap.Plugins.LocalNotifications) return cap.Plugins.LocalNotifications;
  if (typeof cap.registerPlugin === "function") {
    try { return cap.registerPlugin("LocalNotifications"); } catch (_) {}
  }
  return null;
}

function read(key = KEY) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function write(v, key = KEY) { if (ended) return; try { localStorage.setItem(key, v); } catch (_) {} }
function readJson(key) { try { return JSON.parse(read(key) || "null"); } catch (_) { return null; } }

export function available() { return !!plugin(); }
export function isOn() { return read() === "on"; }

// ── reporting ────────────────────────────────────────────────────────────────
function report(name, props) {
  const q = readJson(QUEUE_KEY) || [];
  q.push({ name, props });
  write(JSON.stringify(q.slice(-40)), QUEUE_KEY);
  flush();
}
let flushing = false;
async function flush() {
  if (flushing || ended) return;
  flushing = true;
  try {
    for (let q = readJson(QUEUE_KEY) || []; q.length; q = readJson(QUEUE_KEY) || []) {
      const batch = q.slice(0, 20);
      if (!(await reportReminders(batch))) break; // offline: next launch or return
      write(JSON.stringify((readJson(QUEUE_KEY) || []).slice(batch.length)), QUEUE_KEY);
    }
  } finally { flushing = false; }
}

async function permission(p) { return (await p.checkPermissions()).display; }

// on, off (said no or switched off), blocked (iOS refuses), none (never decided).
async function reportState(p, from) {
  const state = (await permission(p)) === "denied" ? "blocked" : read() || "none";
  const mark = `${new Date().toISOString().slice(0, 10)} ${state}`;
  if (read(STATE_KEY) === mark) return;
  write(mark, STATE_KEY);
  report("remind_state", { state, from });
}

// The same time of day as now, `days` later, but kept between 10:00 and 20:00.
export function remindAt(now, days) {
  const at = new Date(now);
  at.setDate(at.getDate() + days);
  if (at.getHours() < 10) at.setHours(10, 0, 0, 0);
  else if (at.getHours() >= 20) at.setHours(20, 0, 0, 0);
  return at;
}

async function schedule(p) {
  await p.cancel(ids).catch(() => {});
  const now = new Date();
  await p.schedule({
    notifications: SERIES.map(({ id, days }) => ({
      id,
      title: t(`remind_${days}_title`),
      body: t(`remind_${days}_body`),
      // A Date, not a string: the bridge hands it to the plugin as NSDate, and
      // the plugin ignores anything else.
      schedule: { at: remindAt(now, days) },
    })),
  });
}

// Resolves to whether reminders are on now: false if iOS said no.
// `from`: "dialog" | "settings".
export async function set(on, from) {
  const p = plugin();
  if (!p) return false;
  let ok = false;
  try {
    if (on) {
      let perm = await permission(p);
      if (perm !== "granted" && perm !== "denied") {
        perm = (await p.requestPermissions()).display;
        report("remind_perm", { granted: perm === "granted", from });
      }
      if (perm === "granted") { await schedule(p); ok = true; }
    } else {
      await p.cancel(ids);
    }
  } catch (e) { console.warn("reminders:", e); }
  write(ok ? "on" : "off");
  // Switched off by hand: that is an answer, do not ask again.
  if (!on && from === "settings") write(JSON.stringify({ n: NEVER, last: Date.now() }), ASK_KEY);
  await reportState(p, from).catch(() => {});
  return ok;
}

// ── the question ─────────────────────────────────────────────────────────────
function readLog() {
  const log = readJson(ASK_KEY);
  if (log && Number.isFinite(log.n) && Number.isFinite(log.last)) return log;
  // A no given to an older version counts as two: one last question, two weeks on.
  if (read() !== "off") return { n: 0, last: 0 };
  const old = { n: 2, last: Date.now() };
  write(JSON.stringify(old), ASK_KEY);
  return old;
}

export function noteBuy() { write(String(Number(read(BUYS_KEY) || 0) + 1), BUYS_KEY); }

export async function blocked() {
  const p = plugin();
  return !!p && (await permission(p).catch(() => "")) === "denied";
}

// What to show now: "ask", "blocked" (the way to iPhone Settings) or null.
export async function question() {
  const p = plugin();
  if (!p || Number(read(BUYS_KEY) || 0) < 2) return null;
  try {
    const perm = await permission(p);
    if (perm === "granted" && isOn()) return null;
    if (!due(readLog(), Date.now())) return null;
    return perm === "denied" ? "blocked" : "ask";
  } catch (_) { return null; }
}

// The dialog is on screen. Returns the number of this question, from 1;
// 0 when the player opened it from settings.
export function noteAsked(kind, byPlayer) {
  if (byPlayer) return 0;
  const log = askedOnce(readLog(), Date.now());
  write(JSON.stringify(log), ASK_KEY);
  report("remind_ask", { n: log.n, kind });
  return log.n;
}

export function noteAnswer(kind, n, yes) {
  if (!yes && !isOn()) write("off");
  if (n) report("remind_answer", { n, kind, yes });
  const p = plugin();
  if (!yes && p) reportState(p, "dialog").catch(() => {});
}

// The game's page in iPhone Settings. If notifications are allowed there, the
// reminders are on after the return.
export function openPhoneSettings() {
  write("1", SETTINGS_KEY);
  window.location.href = "app-settings:notifications"; // Capacitor hands schemes it does not know to iOS
}

// On launch and on every return to the game.
export async function refresh() {
  const p = plugin();
  if (!p) return;
  try {
    const perm = await permission(p);
    if (read(SETTINGS_KEY)) {
      try { localStorage.removeItem(SETTINGS_KEY); } catch (_) {}
      if (perm === "granted") { write("on"); window.dispatchEvent(new Event("reminders-changed")); }
    }
    if (perm === "granted" && isOn()) await schedule(p);
    await reportState(p, "open");
    flush();
  } catch (_) { /* next time */ }
}

// Once, at launch: also notes which reminder brought the player back.
export function start() {
  const p = plugin();
  if (!p) return;
  try {
    p.addListener("localNotificationActionPerformed", (e) => {
      const from = SERIES.find((s) => s.id === (e && e.notification && e.notification.id));
      if (from) report("remind_open", { days: from.days });
    });
  } catch (_) {}
  refresh();
}

// Part of "delete progress".
export function clear() {
  const p = plugin();
  if (p) p.cancel(ids).catch(() => {});
  ended = true;
  for (const k of [KEY, ASK_KEY, STATE_KEY, SETTINGS_KEY, BUYS_KEY, QUEUE_KEY]) {
    try { localStorage.removeItem(k); } catch (_) {}
  }
}
