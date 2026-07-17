import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Act, Effect, Keys } from "./protocol.js";
import {
  DEFAULT_LAYOUT,
  PLUS_DIALS,
  DIAL_KEYCODES,
  layoutForKeyCount,
  resolveKey,
  keycapAt,
  overflowSlots,
  unpackRgb,
} from "./mapping.js";
import { ICON_TO_LUCIDE } from "./keycaps.js";
import { getAppIconPng, isAppRunning } from "./app-icons.js";
import { renderKey, renderLcdZone, renderInfoBar, canRenderIcons } from "./renderer.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Neutral "light key" background for action keys (white keycaps, dark glyphs).
const ACTION_BG = { r: 236, g: 234, b: 230 };
// An agent key with no active task: a cream keycap, like the unlit hardware —
// not black, which reads as "broken".
const AGENT_OFF_BG = { r: 246, g: 245, b: 241 };
// The periwinkle center dot every agent keycap carries on the real device.
const AGENT_DOT = { r: 112, g: 103, b: 194 };
// Reasoning touch buttons (Neo): they have no icon, so shade encodes direction —
// a dim indigo for "less thinking" (down) and a bright one for "more" (up).
const REASON_DOWN_BG = { r: 30, g: 33, b: 60 };
const REASON_UP_BG = { r: 90, g: 96, b: 190 };

// Press-and-hold threshold (ms) for agent keys that carry a `hold` action. A
// release before this is a click (agent select). Once the threshold is reached
// while still held, the hold keycode fires immediately so the ChatGPT app can
// react without waiting for finger-up.
export const HOLD_MS = 400;

// How long without host RPC traffic before we treat ChatGPT as disconnected and
// show the offline launcher strip. Used in helper mode (virtual HID stays up
// even when the app is gone). Shim mode sets hostIdleMs to 0 and uses the
// shim socket open/close as the source of truth instead — ChatGPT often stops
// polling after the first handshake while still showing Connected.
export const HOST_IDLE_MS = 12_000;

// How often to re-check which launcher apps are running (Main UI green badges).
// Stream Deck software updates quickly; keep this snappy without hammering osascript.
export const RUNNING_POLL_MS = 1_500;

/** Black keycap behind app logos (matches Stream Deck software). */
const APP_ICON_BG = { r: 0, g: 0, b: 0 };
/**
 * Stream Deck "Open Application" running LED: pure #00FF00.
 * renderKey places the small corner dot; color is passed through.
 */
const RUNNING_BADGE = { r: 0, g: 255, b: 0 };

/**
 * Top-row launchers shown while ChatGPT is not connected (key indices 0..3).
 * Index 0 relaunches ChatGPT with the Codex Micro shim; the rest open apps.
 * Icons are the real macOS app logos (see {@link getAppIconPng}); `lucide` is
 * only a fallback if extraction fails.
 */
export const OFFLINE_LAUNCHERS = Object.freeze([
  {
    id: "chatgpt",
    appKey: "chatgpt",
    lucide: "sparkles",
    bg: APP_ICON_BG,
    launch: launchChatGptShim,
  },
  {
    id: "claude",
    appKey: "claude",
    lucide: "bot",
    bg: APP_ICON_BG,
    launch: () => openMacApp("Claude"),
  },
  {
    id: "gemini",
    appKey: "gemini",
    lucide: "gem",
    bg: APP_ICON_BG,
    launch: () => openMacApp("Gemini"),
  },
  {
    id: "ghostty",
    appKey: "ghostty",
    lucide: "terminal",
    bg: APP_ICON_BG,
    launch: () => openMacApp("Ghostty"),
  },
]);

/** Launch ChatGPT via shim/launch-chatgpt.sh (detached, does not block the bridge). */
export function launchChatGptShim() {
  const script = path.join(REPO_ROOT, "shim", "launch-chatgpt.sh");
  spawn("bash", [script], {
    detached: true,
    stdio: "ignore",
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      CODEX_MICRO_SOCKET: process.env.CODEX_MICRO_SOCKET || "/tmp/codex-micro-vhid.sock",
    },
  }).unref();
}

/** Open a macOS .app by name (`open -a`). */
export function openMacApp(name) {
  spawn("open", ["-a", name], { detached: true, stdio: "ignore" }).unref();
}

// LCD dial labels (Stream Deck +). Index = encoder index.
const DIAL_LABELS = {
  [PLUS_DIALS.reason]: { lucide: "brain", text: "Think" },
  [PLUS_DIALS.mic]: { lucide: "mic", text: "Talk" },
  [PLUS_DIALS.codex]: { lucide: "square-terminal", text: "Submit" },
};

/**
 * Drives an Elgato Stream Deck (v7 API) as the Codex Micro's front end.
 *
 * Uses the device's `CONTROLS` model: buttons, encoders (dials), and the LCD
 * segment are discovered at runtime rather than assumed. On a Stream Deck +:
 *   - top row keys   → agent status slots (live state colors + center dot)
 *   - bottom row keys → action keys (Fast / Approve / Reject / Split, with icons)
 *   - dial 0 rotate   → reasoning depth (ENC_CW / ENC_CC); press → ENC_CLK
 *   - dial 1 press    → push-to-talk (mic)
 *   - dial 2 press    → submit (codex)
 *   - LCD strip       → labels for the three active dials
 *
 * Until the ChatGPT host is live, the top row is a launcher strip (ChatGPT shim,
 * Claude, Gemini, Ghostty) and the LCD says "Waiting for ChatGPT". When the host
 * connects, the normal Codex layout takes over; disconnect restores launchers.
 *
 * `@elgato-stream-deck/node` is an optional dependency, imported dynamically.
 */
export class StreamDeckBackend {
  /**
   * @param {import("./emulator.js").CodexMicroEmulator} emulator
   * @param {object} [opts]
   * @param {string} [opts.path]   specific device path; otherwise first found
   * @param {Array}  [opts.layout] key layout override (see mapping.js)
   * @param {boolean} [opts.assumeHost] treat the host as already live (tests)
   * @param {number}  [opts.hostIdleMs] idle timeout before offline UI; 0 = never
   *   (use with explicit setHostConnected / setHostDisconnected, e.g. shim mode)
   * @param {typeof OFFLINE_LAUNCHERS} [opts.offlineLaunchers] override offline keys
   */
  constructor(emulator, opts = {}) {
    this.emulator = emulator;
    this.explicitLayout = opts.layout ?? null;
    this.path = opts.path;
    this.hostIdleMs = opts.hostIdleMs ?? HOST_IDLE_MS;
    this.offlineLaunchers = opts.offlineLaunchers ?? OFFLINE_LAUNCHERS;
    this.deck = null;
    this.layout = opts.layout ?? DEFAULT_LAYOUT;
    this.icons = false;

    this.buttons = []; // button control defs, indexed by control.index
    this.encoders = []; // encoder control defs
    this.lcd = null; // lcd-segment control def
    this.overflow = []; // agent slots shown on the info bar, not on a key
    this._listening = false; // MIC held (push-to-talk) — flips the info bar
    this._lastModel = null; // latest lighting model, for info-bar repaints
    // Agent-key hold state: key index -> timer handle while waiting for HOLD_MS.
    // After the timer fires, the index is stored in _holdFired so release is a no-op.
    this._holdTimers = new Map();
    this._holdFired = new Set();
    // Host (ChatGPT) presence via shim/RPC. UI mode is separate: user can leave
    // Micro for the main launcher strip while the host stays connected.
    this._hostLive = opts.assumeHost === true;
    // 'micro' = Codex Micro management; 'main' = app launchers (home).
    this._uiMode = this._hostLive ? "micro" : "main";
    this._hostIdleTimer = null;
    this._runningApps = new Set(); // appKey strings currently running
    this._runningPollTimer = null;
    this._onRequest = () => {
      this.noteHostActivity().catch(() => {});
    };
    this._onLighting = (model) => {
      // Await the connected paint so agent colors don't race the static keys.
      this.noteHostActivity()
        .then(() => this._paint(model))
        .catch(() => {});
    };
  }

  async start() {
    let mod;
    try {
      mod = await import("@elgato-stream-deck/node");
    } catch {
      throw new Error(
        "@elgato-stream-deck/node is not installed. Run `npm install` (it is an " +
          "optional dependency) or use --input keyboard to test without hardware.",
      );
    }

    const { openStreamDeck, listStreamDecks } = mod;
    let path = this.path;
    if (!path) {
      const found = await listStreamDecks();
      if (!found.length) throw new Error("No Stream Deck found.");
      path = found[0].path;
    }

    this.deck = await openStreamDeck(path);

    // Discover controls (v7 model). NUM_KEYS/ICON_SIZE don't exist in v7.
    const controls = this.deck.CONTROLS ?? [];
    this.buttons = controls.filter((c) => c.type === "button").sort((a, b) => a.index - b.index);
    this.encoders = controls.filter((c) => c.type === "encoder").sort((a, b) => a.index - b.index);
    this.lcd = controls.find((c) => c.type === "lcd-segment") ?? null;

    this.icons = await canRenderIcons();
    this.layout = this.explicitLayout ?? layoutForKeyCount(this.buttons.length);
    this.overflow = overflowSlots(this.layout);

    // Blank keys until ChatGPT talks to us; LCD shows a waiting cue instead of
    // a fake "ready" Codex layout.
    await this.deck.clearPanel();

    // v7: both key and dial presses arrive via down/up with a control object.
    this.deck.on("down", (control) => this._onDown(control));
    this.deck.on("up", (control) => this._onUp(control));
    this.deck.on("rotate", (control, amount) => this._onRotate(control, amount));
    this.deck.on("error", () => {});

    this.emulator.on("request", this._onRequest);
    this.emulator.on("lighting", this._onLighting);

    // If tests/startup already marked the host live, paint Micro; else main.
    if (this._hostLive && this._uiMode === "micro") await this._paintConnectedUi();
    else await this._paintWaitingUi();
    return this.deck;
  }

  /**
   * Mark the ChatGPT host as active. Called on every inbound RPC (and lighting).
   * First transition opens Micro UI. When hostIdleMs > 0, refreshes the idle
   * timer; when 0 (shim mode), stays live until setHostDisconnected.
   * Does not yank the user back to Micro if they already chose Main.
   * @returns {Promise<void>}
   */
  async noteHostActivity() {
    if (this._hostIdleTimer) {
      clearTimeout(this._hostIdleTimer);
      this._hostIdleTimer = null;
    }
    const becameLive = !this._hostLive;
    this._hostLive = true;
    if (this.hostIdleMs > 0) {
      this._hostIdleTimer = setTimeout(() => {
        this.setHostDisconnected().catch(() => {});
      }, this.hostIdleMs);
    }
    if (becameLive) {
      this._uiMode = "micro";
      await this._paintConnectedUi();
    }
  }

  /**
   * Explicit host-up (e.g. shim socket open). Same as noteHostActivity but the
   * name makes call sites clear. Prefer this for transport-level signals.
   * @returns {Promise<void>}
   */
  async setHostConnected() {
    return this.noteHostActivity();
  }

  /**
   * Host gone (shim disconnect, idle timeout). Force Main launcher strip.
   */
  async setHostDisconnected() {
    if (this._hostIdleTimer) {
      clearTimeout(this._hostIdleTimer);
      this._hostIdleTimer = null;
    }
    if (!this._hostLive) {
      this._uiMode = "main";
      if (this.deck) await this._paintWaitingUi();
      return;
    }
    this._hostLive = false;
    this._uiMode = "main";
    this._listening = false;
    this._lastModel = null;
    this._clearAllHoldTimers();
    await this._paintWaitingUi();
  }

  /** Switch to the app-launcher home strip (host may still be connected). */
  async showMainUi() {
    this._uiMode = "main";
    this._listening = false;
    this._clearAllHoldTimers();
    // _paintWaitingUi starts the running-app poll.
    await this._paintWaitingUi();
  }

  /** Switch to Codex Micro management (requires host still live). */
  async showMicroUi() {
    if (!this._hostLive) return;
    this._uiMode = "micro";
    this._stopRunningPoll();
    await this._paintConnectedUi();
    // Restore agent colors if we have a last lighting model.
    if (this._lastModel) await this._paint(this._lastModel);
  }

  // --- input ---------------------------------------------------------------

  _onDown(control) {
    // Main strip (host offline, or user left Micro): top-row launchers only.
    if (!this._hostLive || this._uiMode === "main") {
      if (control.type === "button") this._runOfflineLauncher(control.index);
      return;
    }
    if (control.type === "button") {
      const entry = this.layout[control.index];
      // Neo reasoning buttons: no dial, so a press is one rotation tick. The app
      // only advances reasoning on ENC_CW/CC with act === 2 (a single event).
      if (entry?.kind === "reason") {
        this.emulator.sendKey(entry.keycode, Act.ROTATE);
        return;
      }
      // Bottom-right key (row 2 last): hold → Main menu; tap → normal key action.
      if (this._isHomeHoldKey(control.index)) {
        this._armHomeHold(control.index);
        return;
      }
      // Agent keys with a hold action: start a timer. If still held at HOLD_MS,
      // fire the action immediately (see _armHold / _onUp).
      if (entry?.kind === "agent" && entry.hold) {
        this._armHold(control.index, entry);
        return;
      }
      const resolved = resolveKey(control.index, this.layout);
      if (resolved) {
        this.emulator.sendKey(resolved.keycode, Act.PRESS, resolved.agent);
        if (entry?.keycap === "MIC") this._setListening(true);
      }
    } else if (control.type === "encoder") {
      this._encoderKey(control.index, Act.PRESS);
    }
  }

  _onUp(control) {
    // Main launchers fire on press only — release is a no-op.
    if (!this._hostLive || this._uiMode === "main") return;
    if (control.type === "button") {
      const entry = this.layout[control.index];
      if (entry?.kind === "reason") return; // fired once on press
      if (this._isHomeHoldKey(control.index)) {
        this._releaseHomeHold(control.index, entry);
        return;
      }
      // Agent key with a hold action: early release = agent select; after the
      // hold already fired at the threshold, release is a no-op.
      if (entry?.kind === "agent" && entry.hold) {
        this._releaseHold(control.index, entry);
        return;
      }
      const resolved = resolveKey(control.index, this.layout);
      if (resolved) {
        this.emulator.sendKey(resolved.keycode, Act.RELEASE, resolved.agent);
        if (entry?.keycap === "MIC") this._setListening(false);
      }
    } else if (control.type === "encoder") {
      this._encoderKey(control.index, Act.RELEASE);
    }
  }

  /**
   * Bottom-right of the 2×4 grid (Neo/Plus key index 7): hold for Main menu.
   * On Neo this is the CLICK keycap.
   */
  _homeKeyIndex() {
    return this.layout.length >= 8 ? 7 : -1;
  }

  _isHomeHoldKey(keyIndex) {
    return keyIndex === this._homeKeyIndex();
  }

  /**
   * Run a Main-strip launcher. ChatGPT is special when the host is still live:
   * return to Micro management instead of re-launching the app.
   */
  _runOfflineLauncher(keyIndex) {
    const entry = this.offlineLaunchers[keyIndex];
    if (!entry) return;
    if (entry.id === "chatgpt" && this._hostLive) {
      this.showMicroUi().catch(() => {});
      return;
    }
    if (!entry.launch) return;
    try {
      entry.launch();
    } catch {
      /* launch is best-effort */
    }
    // App may take a moment to appear in pgrep — refresh badges shortly.
    if (this._uiMode === "main") {
      setTimeout(() => this._pollRunningBadges().catch(() => {}), 800);
      setTimeout(() => this._pollRunningBadges().catch(() => {}), 2500);
    }
  }

  /** Hold bottom-right past HOLD_MS → Main menu (host stays connected). */
  _armHomeHold(keyIndex) {
    this._clearHoldTimer(keyIndex);
    this._holdFired.delete(keyIndex);
    const timer = setTimeout(() => {
      this._holdTimers.delete(keyIndex);
      this._holdFired.add(keyIndex);
      this.showMainUi().catch(() => {});
    }, HOLD_MS);
    this._holdTimers.set(keyIndex, timer);
  }

  /**
   * Release bottom-right: early release = normal key tap (e.g. ENC_CLK);
   * after home already fired, release is a no-op.
   */
  _releaseHomeHold(keyIndex, entry) {
    if (this._holdTimers.has(keyIndex)) {
      this._clearHoldTimer(keyIndex);
      // Quick tap: fire the key's normal action (CLICK / ENC_CLK on Neo).
      if (entry?.kind === "action" && entry.keycode) {
        this.emulator.tapAction(entry.keycode);
      } else {
        const resolved = resolveKey(keyIndex, this.layout);
        if (resolved) this.emulator.tapAction(resolved.keycode);
      }
      return;
    }
    this._holdFired.delete(keyIndex);
  }

  /**
   * Arm a hold timer for an agent key. Fires the hold action as soon as HOLD_MS
   * elapses while the key is still down, so the host app reacts mid-press.
   */
  _armHold(keyIndex, entry) {
    this._clearHoldTimer(keyIndex);
    this._holdFired.delete(keyIndex);
    const timer = setTimeout(() => {
      this._holdTimers.delete(keyIndex);
      this._holdFired.add(keyIndex);
      this.emulator.tapAction(entry.hold);
    }, HOLD_MS);
    this._holdTimers.set(keyIndex, timer);
  }

  /**
   * Handle release of a hold-capable agent key.
   * - Timer still pending (released early): cancel and select the agent.
   * - Hold already fired at threshold: consume the flag, send nothing more.
   */
  _releaseHold(keyIndex, entry) {
    if (this._holdTimers.has(keyIndex)) {
      this._clearHoldTimer(keyIndex);
      this.emulator.tapAgent(entry.slot);
      return;
    }
    this._holdFired.delete(keyIndex);
  }

  _clearHoldTimer(keyIndex) {
    const timer = this._holdTimers.get(keyIndex);
    if (timer != null) {
      clearTimeout(timer);
      this._holdTimers.delete(keyIndex);
    }
  }

  _clearAllHoldTimers() {
    for (const timer of this._holdTimers.values()) clearTimeout(timer);
    this._holdTimers.clear();
    this._holdFired.clear();
  }

  _encoderKey(index, act) {
    if (index === PLUS_DIALS.mic) this.emulator.sendKey(DIAL_KEYCODES.mic, act);
    else if (index === PLUS_DIALS.codex) this.emulator.sendKey(DIAL_KEYCODES.codex, act);
    else if (index === PLUS_DIALS.reason) this.emulator.sendKey(Keys.ENCODER_CLICK, act);
  }

  _onRotate(control, amount) {
    // Only while the Micro management UI is active (not Main / offline).
    if (!this._hostLive || this._uiMode !== "micro") return;
    if (control.index !== PLUS_DIALS.reason) return;
    // Turning right (clockwise, amount >= 0) raises reasoning depth; left lowers
    // it. The app maps ENC_CC -> ArrowUp and ENC_CW -> ArrowDown in its effort
    // list, so right sends ENC_CC. Each tick is a single event with act === 2
    // (not a press/release pair) — the only form the app treats as rotation.
    const key = amount >= 0 ? Keys.ENCODER_CCW : Keys.ENCODER_CW;
    for (let i = 0; i < Math.max(1, Math.abs(amount)); i++) {
      this.emulator.sendKey(key, Act.ROTATE);
    }
  }

  // --- output --------------------------------------------------------------

  /** Full connected UI: action icons + idle agent keys + LCD/info bar. */
  async _paintConnectedUi() {
    if (!this.deck || !this._hostLive) return;
    this._stopRunningPoll();
    await this._paintStatic();
    // Decks with dials (Stream Deck +) label the LCD strip per encoder; the Neo
    // has no dials, so its info bar shows the overflow agent slots instead.
    if (this.encoders.length > 0) await this._paintLcdLabels();
    else await this._paintInfoBar();
  }

  /**
   * Main / home UI: top-row app launchers + status on the LCD strip.
   * When host is live, ChatGPT key returns to Micro (does not relaunch);
   * LCD says so. When host is offline, ChatGPT launches the shimmed app.
   * Running apps get a green badge at the bottom-right of their key.
   */
  async _paintWaitingUi() {
    if (!this.deck) return;
    try {
      await this.deck.clearPanel();
    } catch {
      /* best-effort */
    }
    await this._refreshRunningApps();
    // Top row: ChatGPT / Claude / Gemini / Ghostty — real app logos.
    for (let i = 0; i < this.offlineLaunchers.length; i++) {
      await this._paintLauncherKey(i);
    }
    if (!this.lcd || !this.icons) return;
    const { width, height } = this.lcd.pixelSize;
    const waitingText = this._hostLive ? "Main · GPT = Micro" : "Waiting for ChatGPT";
    const buf = await renderInfoBar({ width, height, waiting: true, waitingText });
    if (!buf) return;
    try {
      if (typeof this.deck.fillLcd === "function") {
        await this.deck.fillLcd(this.lcd.id, buf, { format: "rgb" });
      } else if (typeof this.deck.fillLcdRegion === "function") {
        await this.deck.fillLcdRegion(this.lcd.id, 0, 0, buf, {
          format: "rgb",
          width,
          height,
        });
      }
    } catch {
      /* LCD is best-effort */
    }
    this._startRunningPoll();
  }

  /** Paint one Main-strip launcher key (logo + optional running badge). */
  async _paintLauncherKey(keyIndex) {
    const entry = this.offlineLaunchers[keyIndex];
    if (!entry) return;
    const imagePath = entry.appKey ? await getAppIconPng(entry.appKey) : null;
    const running = entry.appKey ? this._runningApps.has(entry.appKey) : false;
    await this._fillKey(keyIndex, entry.bg ?? APP_ICON_BG, {
      lucide: entry.lucide,
      imagePath,
      badge: running ? RUNNING_BADGE : null,
    });
  }

  /** Probe which launcher apps are running; update `_runningApps`. */
  async _refreshRunningApps() {
    const next = new Set();
    await Promise.all(
      this.offlineLaunchers.map(async (entry) => {
        if (!entry?.appKey) return;
        if (await isAppRunning(entry.appKey)) next.add(entry.appKey);
      }),
    );
    this._runningApps = next;
  }

  /**
   * While on Main, poll running apps and repaint keys whose badge changed.
   */
  _startRunningPoll() {
    this._stopRunningPoll();
    if (this._uiMode !== "main") return;
    this._runningPollTimer = setInterval(() => {
      this._pollRunningBadges().catch(() => {});
    }, RUNNING_POLL_MS);
    // Don't keep the Node process alive for this poll alone (tests / clean exit).
    this._runningPollTimer.unref?.();
  }

  _stopRunningPoll() {
    if (this._runningPollTimer) {
      clearInterval(this._runningPollTimer);
      this._runningPollTimer = null;
    }
  }

  async _pollRunningBadges() {
    if (this._uiMode !== "main" || !this.deck) return;
    const prev = this._runningApps;
    await this._refreshRunningApps();
    for (let i = 0; i < this.offlineLaunchers.length; i++) {
      const key = this.offlineLaunchers[i]?.appKey;
      if (!key) continue;
      if (prev.has(key) !== this._runningApps.has(key)) {
        await this._paintLauncherKey(i);
      }
    }
  }

  /** Paint the static action-key icons once; agent keys start as cream keycaps. */
  async _paintStatic() {
    for (let i = 0; i < this.layout.length; i++) {
      const entry = this.layout[i];
      if (entry?.kind === "action") await this._drawAction(i);
      else if (entry?.kind === "agent") await this._fillKey(i, AGENT_OFF_BG, { dot: AGENT_DOT });
      else if (entry?.kind === "reason") {
        await this._fillKey(i, entry.dir === "up" ? REASON_UP_BG : REASON_DOWN_BG);
      }
    }
  }

  /** Paint agent-slot colors from the latest lighting model. */
  async _paint(model) {
    // Always keep the latest model so returning to Micro restores colors.
    this._lastModel = model;
    if (!this._hostLive || this._uiMode !== "micro") return;
    for (let i = 0; i < this.layout.length; i++) {
      const entry = this.layout[i];
      if (entry?.kind !== "agent") continue;
      const bg = agentBg(model.slots[entry.slot]);
      await this._fillKey(i, bg, { dot: AGENT_DOT });
    }
    // Overflow agents live on the info bar (Neo); keep them in sync.
    if (this.encoders.length === 0 && this.overflow.length) await this._paintInfoBar();
  }

  /** Toggle the push-to-talk "Listening…" overlay on the info bar. */
  _setListening(on) {
    if (this._uiMode !== "micro") return;
    if (this._listening === on) return;
    this._listening = on;
    this._paintInfoBar().catch(() => {});
  }

  async _drawAction(keyIndex) {
    const cap = keycapAt(keyIndex, this.layout);
    const lucide = cap ? ICON_TO_LUCIDE[cap.icon] ?? null : null;
    await this._fillKey(keyIndex, ACTION_BG, { lucide });
  }

  /** Fill one key, using the button's real pixel size for image feedback. */
  async _fillKey(keyIndex, bg, { lucide = null, dot = null, imagePath = null, badge = null } = {}) {
    if (!this.deck) return;
    const button = this.buttons[keyIndex];
    const canImage =
      button?.feedbackType === "lcd" && this.icons && (lucide || dot || imagePath || badge);

    if (canImage) {
      const size = button.pixelSize?.width ?? 96;
      const buf = await renderKey({ size, bg, lucide, dot, imagePath, badge });
      if (buf) {
        try {
          await this.deck.fillKeyBuffer(keyIndex, buf, { format: "rgb" });
          return;
        } catch {
          /* fall through to color */
        }
      }
    }
    try {
      await this.deck.fillKeyColor(keyIndex, bg.r, bg.g, bg.b);
    } catch {
      /* key may not support color feedback */
    }
  }

  /** Draw dial labels on the LCD strip so the touchscreen is lit and useful. */
  async _paintLcdLabels() {
    if (!this.deck || !this.lcd || !this.icons) return;
    if (typeof this.deck.fillLcdRegion !== "function") return;

    const { width, height } = this.lcd.pixelSize;
    const zoneCount = Math.max(this.encoders.length, 1);
    const zoneW = Math.floor(width / zoneCount);

    for (let i = 0; i < zoneCount; i++) {
      const label = DIAL_LABELS[i] ?? { lucide: null, text: "" };
      try {
        const buf = await renderLcdZone({ width: zoneW, height, lucide: label.lucide, text: label.text });
        if (buf) {
          await this.deck.fillLcdRegion(this.lcd.id, i * zoneW, 0, buf, {
            format: "rgb",
            width: zoneW,
            height,
          });
        }
      } catch {
        /* LCD labels are best-effort */
      }
    }
  }

  /**
   * Draw the Neo info bar. Normally it shows the agent slots that don't fit on
   * keys (this deck's overflow) as colored zones with a center dot; while MIC is
   * held it flips to a full-width "Listening…" cue. The Neo LCD service rejects
   * `fillLcdRegion`, so we render one full-width buffer and use `fillLcd`.
   */
  async _paintInfoBar() {
    if (!this.deck || !this.lcd || !this.icons) return;
    if (typeof this.deck.fillLcd !== "function") return;

    const { width, height } = this.lcd.pixelSize;
    let buf;
    if (this._listening) {
      buf = await renderInfoBar({ width, height, listening: true });
    } else {
      const agents = this.overflow.map((slot) => ({
        slot,
        label: String(slot + 1),
        bg: agentBg(this._lastModel?.slots?.[slot]),
      }));
      buf = await renderInfoBar({ width, height, agents, dot: AGENT_DOT });
    }
    if (!buf) return;
    try {
      await this.deck.fillLcd(this.lcd.id, buf, { format: "rgb" });
    } catch {
      /* info bar is best-effort */
    }
  }

  async stop() {
    this._clearAllHoldTimers();
    this._stopRunningPoll();
    if (this._hostIdleTimer) {
      clearTimeout(this._hostIdleTimer);
      this._hostIdleTimer = null;
    }
    this.emulator.off?.("request", this._onRequest);
    this.emulator.off?.("lighting", this._onLighting);
    this._hostLive = false;
    if (!this.deck) return;
    try {
      await this.deck.clearPanel();
      await this.deck.close();
    } catch {
      /* ignore */
    }
    this.deck = null;
  }
}

// An agent slot's key color: its live state color when a task is active
// (idle=white, thinking=blue, complete=green, needs-input=amber, error=pink),
// otherwise a cream "unlit keycap".
function agentBg(thread) {
  if (thread && thread.b !== 0 && thread.e !== Effect.off) return unpackRgb(thread.c ?? 0);
  return AGENT_OFF_BG;
}
