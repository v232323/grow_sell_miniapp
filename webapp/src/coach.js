// First-run onboarding — contextual coach-marks that guide the player through the
// core loop on the real UI (plant → collect → kitchen/stove → shop → register →
// bag → upgrade), replacing the old passive slide carousel.
//
// A single translucent overlay spotlights one live DOM element at a time with a
// short instruction. Auto-advancing steps complete when the game state shows the
// action was done (e.g. a bed becomes busy); informational steps advance on a
// button. The overlay is pointer-events:none so the highlighted control stays
// fully tappable — only the "next" button re-enables pointer events.
//
// Progress is stored in localStorage (client-only FTUE), independent of the
// server-authoritative game state; finishing marks the tutorial done server-side.

import { state } from "./game.js";
import * as game from "./game.js";
import { data } from "./data.js";
import * as tg from "./platform.js";
import { t } from "./i18n.js";
import { storageKey } from "./profile.js";

const STORE_KEY = storageKey("gsc_coach_step");

let started = false;
let finished = false;
let idx = 0;
let active = "garden";          // last screen the UI told us about
const signals = new Set();      // one-shot events (served, bag) that steps wait on
let root = null;
let lastSig = "";               // guards against rebuilding the marks every tick
let baseline = 0;               // metric snapshot when the current step began

// ── helpers to find live anchor elements ─────────────────────────────────────
function cellEl(status) { return document.querySelector(`#screen .cell.cell-${status}`); }
function builtCellEl() { return document.querySelector("#screen .cell:not(.cell-locked)"); }
function tabEl(name) { return document.querySelector(`.tab[data-screen="${name}"]`); }

// Metrics for action steps. A step with a `metric` completes when the metric rises
// ABOVE the value captured when the step became current — so it counts an action
// the player does now, not pre-existing state. This keeps a replay (on an advanced
// account, garden already full) walking through every step instead of skipping.
function plantedBedCount() { return state.garden.filter((c) => c.built && (c.item || c.stock > 0)).length; }
function resourceQtyInInventory() {
  return Object.keys(state.inventory).reduce((n, id) => (data.resourceById[id] ? n + state.inventory[id] : n), 0);
}
function stockedShelfCount() { return state.shop.filter((c) => c.built && c.stock > 0).length; }

// Can the player actually perform this step's action right now? If not (e.g. a
// replay on a full garden with no free bed), the step auto-skips instead of
// dead-ending the tutorial.
function hasIdleGardenBed() { return state.garden.some((c) => c.built && !c.item && c.stock <= 0); }
function hasCropToCollect() { return state.garden.some((c) => c.built && (c.item || c.stock > 0)); }
function canStockAShelf() {
  return state.shop.some((c) => c.built && !c.item && c.stock <= 0)
    && Object.keys(state.inventory).some((id) => state.inventory[id] > 0);
}

// ── the guided sequence ──────────────────────────────────────────────────────
const STEPS = [
  { // 0 — plant
    key: "coach_1",
    hand: true,
    screen: "garden",
    anchor: () => cellEl("idle"),
    metric: plantedBedCount,
    canAct: hasIdleGardenBed,
  },
  { // 1 — collect
    // Two texts and no finger until it is ripe: while it grows, a tap there lands
    // on the "finish now for gems" button.
    key: () => (cellEl("ready") ? "coach_2_ready" : "coach_2"),
    hand: () => !!cellEl("ready"),
    screen: "garden",
    anchor: () => cellEl("ready") || cellEl("busy"),
    metric: resourceQtyInInventory,
    canAct: hasCropToCollect,
  },
  { // 2 — go to kitchen
    key: "coach_3",
    anchor: () => tabEl("kitchen"),
    done: () => active === "kitchen",
  },
  { // 3 — need a stove (info)
    key: "coach_4",
    screen: "kitchen",
    anchor: () => cellEl("locked") || builtCellEl(),
    manual: true,
  },
  { // 4 — go to shop
    key: "coach_5",
    anchor: () => tabEl("shop"),
    done: () => active === "shop",
  },
  { // 5 — stock a shelf
    key: "coach_6",
    hand: true,
    screen: "shop",
    anchor: () => cellEl("idle"),
    metric: stockedShelfCount,
    canAct: canStockAShelf,
  },
  { // 6 — collect payment: the customer at the head of the line is the target
    key: "coach_7",
    screen: "shop",
    anchor: () => document.querySelector("#floor .cs.front"),
    done: () => signals.has("served"),
  },
  { // 7 — open the bag
    key: "coach_8",
    anchor: () => document.getElementById("bag-btn"),
    done: () => signals.has("bag"),
  },
  { // 8 — upgrades (info, final)
    key: "coach_9",
    anchor: () => document.querySelector("#screen .lvl-chip") || builtCellEl(),
    manual: true,
    last: true,
  },
];

// ── lifecycle ────────────────────────────────────────────────────────────────
export function start() {
  if (started) return;
  started = true;
  finished = false;
  idx = clampStep(readStep());
  captureBaseline();
  reportStep();
  ensureRoot();
  refresh();
}

// Replay the onboarding from scratch (used by the "пройти обучение заново" button).
export function restart() {
  started = false;
  finished = false;
  idx = 0;
  signals.clear();
  lastSig = "";
  writeStep(0);
  start();
}

// The server says this account finished onboarding long ago: take the marks down
// without reporting anything.
export function stop() {
  if (!started) return;
  finished = true;
  if (root) { root.replaceChildren(); root.classList.remove("active"); }
}

// Called once when a real first run (not a replay) reaches the end.
let onFinish = () => {};
export function onFirstFinish(fn) { onFinish = fn; }

export function onScreen(name) { active = name; refresh(); }
export function signal(name) { signals.add(name); refresh(); }
export function reposition() { if (started && !finished) paint(); }

// Called after every render() so anchors are re-read from fresh DOM.
export function refresh() {
  if (!started || finished) return;
  // Advance while the current step is satisfied. A `metric` step needs a rise
  // above its captured baseline (a fresh action), never pre-existing state.
  let guard = 0;
  while (idx < STEPS.length && guard++ < STEPS.length) {
    if (!stepComplete(STEPS[idx])) break;
    advanceTo(idx + 1);
  }
  if (idx >= STEPS.length) { finish(); return; }
  paint();
}

function stepComplete(step) {
  if (step.manual) return false;              // advances via its button
  if (step.metric) {
    if (step.canAct && !step.canAct()) return true; // action impossible now → don't dead-end
    return step.metric() > baseline;
  }
  if (step.done) return step.done();          // navigation/signal steps
  return false;
}

function advanceTo(n) { idx = n; writeStep(idx); captureBaseline(); reportStep(); }

// Funnel analytics: tell the server the furthest step reached, once per step per
// device, and only for a real first run (a replay from settings would pollute
// the funnel). Step 0 is sent on start, so "opened but never planted" is visible.
const REPORTED_KEY = storageKey("gsc_coach_reported");
function reportStep() {
  if (!game.isNewPlayer() || idx > STEPS.length) return;
  let best = -1;
  try { best = parseInt(localStorage.getItem(REPORTED_KEY) ?? "-1", 10); } catch (_) {}
  if (idx <= best) return;
  try { localStorage.setItem(REPORTED_KEY, String(idx)); } catch (_) {}
  game.trackTutorialStep(idx);
}
// Snapshot the current step's metric so completion counts only actions from here on.
function captureBaseline() { const s = STEPS[idx]; baseline = s && s.metric ? s.metric() : 0; }

function finish() {
  finished = true;
  writeStep(STEPS.length);
  if (root) { root.replaceChildren(); root.classList.remove("active"); }
  if (game.isNewPlayer()) { game.completeTutorial(); onFinish(); }
}

// ── rendering ────────────────────────────────────────────────────────────────
function ensureRoot() {
  root = document.getElementById("coach-root");
  if (!root) {
    root = document.createElement("div");
    root.id = "coach-root";
    document.body.appendChild(root);
  }
}

function paint() {
  if (!root) ensureRoot();
  const step = STEPS[idx];
  if (!step) return;

  // A step tied to one screen must not spotlight whatever happens to occupy the
  // same grid position on another one: cellEl() queries the visible `#screen`, so
  // wandering to the Shop during step 1 used to ring a shelf while the text still
  // said "plant your first crop". When the player is off the step's screen we
  // point at the tab that leads back instead of at a wrong element.
  const offScreen = !!step.screen && step.screen !== active;
  const el = offScreen ? tabEl(step.screen) : (step.anchor && step.anchor());
  // Anchor not on screen yet (e.g. waiting for the player to switch tabs): hide
  // the marks but keep the coach alive so the next render can place them.
  if (!el) { root.replaceChildren(); root.classList.remove("active"); lastSig = ""; return; }

  const r = el.getBoundingClientRect();
  // Skip the rebuild (which would restart the bubble's fade every tick) unless the
  // step or the anchor's position actually changed. `offScreen` is part of the
  // signature because the anchor can move without changing rect (tab ↔ cell).
  const key = typeof step.key === "function" ? step.key() : step.key;
  const showHand = !offScreen && (typeof step.hand === "function" ? step.hand() : !!step.hand);
  const sig = `${key}${offScreen ? "b" : ""}${showHand ? "h" : ""}:${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.width)},${Math.round(r.height)}`;
  if (sig === lastSig && root.classList.contains("active")) return;
  lastSig = sig;
  const pad = 6;
  const ring = document.createElement("div");
  ring.className = "coach-ring";
  ring.style.left = `${r.left - pad}px`;
  ring.style.top = `${r.top - pad}px`;
  ring.style.width = `${r.width + pad * 2}px`;
  ring.style.height = `${r.height + pad * 2}px`;

  const bubble = document.createElement("div");
  bubble.className = "coach-bubble";
  // Place below the anchor when it's in the top ~55% of the viewport, else above.
  const below = r.top + r.height / 2 < window.innerHeight * 0.55;
  bubble.classList.add(below ? "coach-below" : "coach-above");
  bubble.style.top = below ? `${r.bottom + 12}px` : "";
  bubble.style.bottom = below ? "" : `${window.innerHeight - r.top + 12}px`;

  const p = document.createElement("p");
  p.className = "coach-text";
  p.textContent = offScreen ? t("coach_return") : t(key);
  bubble.appendChild(p);

  // No "Got it" button while off-screen: an informational step could otherwise be
  // dismissed from a screen where the player never saw what it was pointing at.
  if (step.manual && !offScreen) {
    const btn = document.createElement("button");
    btn.className = "coach-btn";
    btn.textContent = step.last ? t("coach_play") : t("coach_next");
    btn.onclick = () => { tg.haptic("light"); advanceTo(idx + 1); refresh(); };
    bubble.appendChild(btn);
  } else {
    const hint = document.createElement("span");
    hint.className = "coach-progress";
    hint.textContent = `${idx + 1} / ${STEPS.length}`;
    bubble.appendChild(hint);
  }

  root.replaceChildren(ring, bubble);
  // Steps that need a tap on the field get a big moving finger as well: the ring
  // alone was easy to miss, and most players who left never planted anything.
  // It sits on the side away from the bubble, so it never covers the text.
  if (showHand) {
    const hand = document.createElement("div");
    hand.className = `coach-hand ${below ? "coach-hand-top" : "coach-hand-bottom"}`;
    hand.style.left = `${r.left + r.width / 2}px`;
    hand.style.top = `${r.top + r.height / 2}px`;
    root.appendChild(hand);
  }
  root.classList.add("active");
}

// ── persistence (client-only) ────────────────────────────────────────────────
// Part of "delete progress": how far the onboarding got is progress too, and a
// leftover step would leave the next player on this device without a tutorial.
export function clearProgress() {
  try { localStorage.removeItem(STORE_KEY); localStorage.removeItem(REPORTED_KEY); } catch (_) {}
}

function readStep() { try { return parseInt(localStorage.getItem(STORE_KEY) || "0", 10) || 0; } catch (_) { return 0; } }
function writeStep(n) { try { localStorage.setItem(STORE_KEY, String(n)); } catch (_) {} }
function clampStep(n) { return Math.max(0, Math.min(STEPS.length, n | 0)); }
