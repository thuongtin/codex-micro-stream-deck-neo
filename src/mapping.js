import { Keys } from "./protocol.js";
import { DEFAULT_ACTION_KEYS, KEYCAP } from "./keycaps.js";

// Maps physical Stream Deck keys to Codex Micro controls.
//
// Each layout entry is one of:
//   { kind: "agent",  slot }                    agent/thread key (AG00..AG05)
//   { kind: "action", keycode, keycap }         action key (ACT06..ACT12)
//   { kind: "empty" }                           unused
//
// `slot` keys receive per-thread state lighting from v.oai.thstatus and show a
// colored background. `action` keys show their keycap icon on a light key, like
// the hardware. The default targets a 15-key deck (5×3); override for other
// models (Mini 6, XL 32, Plus 8, …).

/** Full-size layout (15-key decks): six agent slots, then six default actions. */
function fullLayout() {
  const layout = [];
  for (let slot = 0; slot < Keys.AGENT.length; slot++) {
    layout.push({ kind: "agent", slot });
  }
  for (const a of DEFAULT_ACTION_KEYS) {
    layout.push({ kind: "action", keycode: a.keycode, keycap: a.keycap });
  }
  return layout;
}

/**
 * Stream Deck + layout (8 keys, 2×4):
 *   top row    = agent status slots 0–3 (colored keys with a center dot)
 *   bottom row = the four action keys Fast / Approve / Reject / Split
 * The remaining Codex controls move to the dials (see {@link PLUS_DIALS}):
 * dial 0 = reasoning depth, dial 1 press = push-to-talk (mic), dial 2 press =
 * submit (codex). Flip top/bottom by swapping the two halves below.
 */
function plusLayout() {
  return [
    { kind: "agent", slot: 0 },
    { kind: "agent", slot: 1 },
    { kind: "agent", slot: 2 },
    { kind: "agent", slot: 3 },
    { kind: "action", keycode: "ACT06", keycap: "FAST" },
    { kind: "action", keycode: "ACT07", keycap: "APPR" },
    { kind: "action", keycode: "ACT08", keycap: "REJ" },
    { kind: "action", keycode: "ACT09", keycap: "SPLIT" },
  ];
}

/**
 * Stream Deck Neo layout (10 buttons + info bar, no dials):
 *   grid keys 0–3 (top row)    = agent status slots 0–3
 *   grid keys 4–7 (bottom row) = MIC / APPR / REJ / CLICK action keys
 *   touch key 8 (left of bar)  = reasoning down (ENC_CW)
 *   touch key 9 (right of bar) = reasoning up   (ENC_CC)
 * The two agent slots that don't fit on keys (4, 5) show on the info bar; see
 * {@link overflowSlots} and StreamDeckBackend. The Neo has no dial, so reasoning
 * moves onto the two rgb touch buttons flanking the info bar. A `reason` entry
 * fires a single ENC rotation tick per press (the only form the app treats as a
 * reasoning change).
 *
 * Agent keys carry an optional `hold` keycode: a quick tap selects the agent
 * (AG0x); holding past the threshold fires that action keycode immediately
 * (while still held) so the ChatGPT app can react mid-press.
 *
 * The Codex Micro has only six action-command slots (ACT06, ACT07, ACT08,
 * ACT09, ACT10_ACT11, ACT12 — note ACT10/ACT11 are one wide key), and each runs
 * whatever command that slot is assigned in the app's Codex Micro settings. The
 * bottom row already uses three (MIC/APPR/REJ), leaving three for holds:
 *   ACT06 → newTask       (assign the ACT06 slot to NEW in the app)
 *   ACT09 → forkThread    (SPLIT — already the default, no change needed)
 *   ACT12 → archiveThread (assign the ACT12 slot to DEL in the app)
 * Agent slot 3 has no hold because there is no fourth free action slot.
 */
function neoLayout() {
  return [
    { kind: "agent", slot: 0, hold: "ACT06" }, // hold → newTask (assign slot = NEW)
    { kind: "agent", slot: 1, hold: "ACT09" }, // hold → forkThread (SPLIT, default)
    { kind: "agent", slot: 2, hold: "ACT12" }, // hold → archiveThread (assign slot = DEL)
    { kind: "agent", slot: 3 }, // no hold: only three free action slots
    { kind: "action", keycode: "ACT10", keycap: "MIC" }, // push-to-talk
    { kind: "action", keycode: "ACT07", keycap: "APPR" },
    { kind: "action", keycode: "ACT08", keycap: "REJ" },
    { kind: "action", keycode: Keys.ENCODER_CLICK, keycap: "CLICK" }, // dial press
    { kind: "reason", keycode: Keys.ENCODER_CW, dir: "down" }, // left touch (−)
    { kind: "reason", keycode: Keys.ENCODER_CCW, dir: "up" }, //  right touch (+)
  ];
}

export const DEFAULT_LAYOUT = fullLayout();
export const PLUS_LAYOUT = plusLayout();
export const NEO_LAYOUT = neoLayout();

/**
 * Dial roles on a Stream Deck + (by encoder index):
 *   reason — rotate drives reasoning depth (ENC_CW/ENC_CC); press = ENC_CLK
 *   mic    — press-and-hold = push-to-talk (MIC / ACT10)
 *   codex  — press = submit  (CODEX / ACT12)
 */
export const PLUS_DIALS = Object.freeze({
  reason: 0,
  mic: 1,
  codex: 2,
});

/** Keycodes for the controls that live on the dials rather than the keys. */
export const DIAL_KEYCODES = Object.freeze({
  mic: "ACT10", // push-to-talk (the wide mic key, ACT10/ACT11)
  codex: "ACT12", // submit
});

/**
 * Pick a layout for a deck by its key count. Falls back to the full layout,
 * truncated to fit, for unrecognised sizes (Mini 6, XL 32, …).
 */
export function layoutForKeyCount(keys) {
  if (keys === 10) return NEO_LAYOUT; // Stream Deck Neo (8 grid + 2 touch)
  if (keys === 8) return PLUS_LAYOUT;
  if (keys >= 12) return DEFAULT_LAYOUT;
  return DEFAULT_LAYOUT.slice(0, keys);
}

/**
 * Agent slots that don't fit on the keys and should be shown on the LCD strip,
 * given a layout. Returns the slot numbers not already placed on a key.
 */
export function overflowSlots(layout, slotCount = Keys.AGENT.length) {
  const onKeys = new Set(
    layout.filter((e) => e.kind === "agent").map((e) => e.slot),
  );
  const out = [];
  for (let s = 0; s < slotCount; s++) if (!onKeys.has(s)) out.push(s);
  return out;
}

/**
 * Resolve a Stream Deck key index to what it should send.
 * @param {number} keyIndex
 * @param {typeof DEFAULT_LAYOUT} [layout]
 * @returns {{keycode: string, agent: number|null}|null}
 */
export function resolveKey(keyIndex, layout = DEFAULT_LAYOUT) {
  const entry = layout[keyIndex];
  if (!entry) return null;
  if (entry.kind === "agent") {
    return { keycode: Keys.AGENT[entry.slot], agent: entry.slot };
  }
  if (entry.kind === "action") {
    return { keycode: entry.keycode, agent: null };
  }
  return null;
}

/** The keycap catalogue entry for a layout slot, if it is an action key. */
export function keycapAt(keyIndex, layout = DEFAULT_LAYOUT) {
  const entry = layout[keyIndex];
  if (!entry || entry.kind !== "action") return null;
  return KEYCAP[entry.keycap] ?? null;
}

/** Unpack a firmware packed-RGB integer into { r, g, b } bytes. */
export function unpackRgb(color) {
  const c = color >>> 0;
  return { r: (c >> 16) & 0xff, g: (c >> 8) & 0xff, b: c & 0xff };
}
