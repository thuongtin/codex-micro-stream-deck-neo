// Unit tests for the Stream Deck backend's input mapping that don't need a
// physical device: they call the handlers directly and assert the emitted
// v.oai.hid notifications. Guards the encoder-rotation contract in particular.

import { test } from "node:test";
import assert from "node:assert/strict";

import { CodexMicroEmulator } from "../src/emulator.js";
import { StreamDeckBackend, HOLD_MS, HOST_IDLE_MS } from "../src/streamdeck.js";
import {
  PLUS_DIALS,
  DIAL_KEYCODES,
  PLUS_LAYOUT,
  NEO_LAYOUT,
  layoutForKeyCount,
  overflowSlots,
} from "../src/mapping.js";
import { Notify } from "../src/protocol.js";

/** Collect every notification the emulator emits. */
function capture(emulator) {
  const notes = [];
  emulator.on("send", (line) => {
    const obj = JSON.parse(line);
    if (obj.m === Notify.HID) notes.push(obj.p);
  });
  return notes;
}

/** Backend for unit tests: host already live so key handlers fire. */
function liveBackend(emulator, opts = {}) {
  return new StreamDeckBackend(emulator, { assumeHost: true, ...opts });
}

/** Wait past the hold threshold (with a small cushion for timer jitter). */
function waitForHold() {
  return new Promise((resolve) => setTimeout(resolve, HOLD_MS + 50));
}

test("reasoning dial rotation emits ENC_CW/ENC_CC with act 2 (single tick)", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator);
  const notes = capture(emulator);

  backend._onRotate({ type: "encoder", index: PLUS_DIALS.reason }, 1); // right -> raise
  backend._onRotate({ type: "encoder", index: PLUS_DIALS.reason }, -1); // left  -> lower

  // Right (clockwise) raises reasoning depth, which the app reads as ENC_CC.
  assert.deepEqual(notes, [
    { k: "ENC_CC", act: 2 },
    { k: "ENC_CW", act: 2 },
  ]);
});

test("rotating other dials does nothing", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator);
  const notes = capture(emulator);
  backend._onRotate({ type: "encoder", index: PLUS_DIALS.mic }, 1);
  assert.equal(notes.length, 0);
});

test("dial presses map to push-to-talk and submit", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator);
  const notes = capture(emulator);

  backend._onDown({ type: "encoder", index: PLUS_DIALS.mic });
  backend._onUp({ type: "encoder", index: PLUS_DIALS.mic });
  backend._onDown({ type: "encoder", index: PLUS_DIALS.codex });
  backend._onUp({ type: "encoder", index: PLUS_DIALS.codex });

  assert.deepEqual(notes, [
    { k: DIAL_KEYCODES.mic, act: 1 },
    { k: DIAL_KEYCODES.mic, act: 0 },
    { k: DIAL_KEYCODES.codex, act: 1 },
    { k: DIAL_KEYCODES.codex, act: 0 },
  ]);
});

test("top-row keys send agent slots, bottom-row keys send actions", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: PLUS_LAYOUT });
  const notes = capture(emulator);

  backend._onDown({ type: "button", index: 0 }); // agent slot 0
  backend._onDown({ type: "button", index: 4 }); // first action (FAST / ACT06)

  assert.equal(notes[0].k, "AG00");
  assert.equal(notes[0].ag, 0);
  assert.equal(notes[1].k, "ACT06");
});

test("a 10-button deck (Neo) selects the Neo layout with two overflow agents", () => {
  assert.equal(layoutForKeyCount(10), NEO_LAYOUT);
  // Four agent slots on keys, so slots 4 and 5 spill onto the info bar.
  assert.deepEqual(overflowSlots(NEO_LAYOUT), [4, 5]);
  assert.deepEqual(
    NEO_LAYOUT.slice(4, 8).map((e) => e.keycap),
    ["MIC", "APPR", "REJ", "CLICK"],
  );
});

test("Neo CLICK key sends the encoder click (dial press)", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  backend._onDown({ type: "button", index: 7 }); // CLICK
  backend._onUp({ type: "button", index: 7 });

  assert.deepEqual(notes, [
    { k: "ENC_CLK", act: 1 },
    { k: "ENC_CLK", act: 0 },
  ]);
});

test("Neo touch buttons nudge reasoning by one tick on press only", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  backend._onDown({ type: "button", index: 8 }); // left touch  → down (ENC_CW)
  backend._onUp({ type: "button", index: 8 }); //   release: nothing
  backend._onDown({ type: "button", index: 9 }); // right touch → up (ENC_CC)
  backend._onUp({ type: "button", index: 9 }); //   release: nothing

  // A single act-2 rotation tick per press, no press/release pair.
  assert.deepEqual(notes, [
    { k: "ENC_CW", act: 2 },
    { k: "ENC_CC", act: 2 },
  ]);
});

test("Neo agent key: a quick tap selects the agent (click)", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  // Released before HOLD_MS → a click: normal agent select press/release.
  backend._onDown({ type: "button", index: 0 });
  backend._onUp({ type: "button", index: 0 });

  assert.deepEqual(notes, [
    { k: "AG00", act: 1, ag: 0 },
    { k: "AG00", act: 0, ag: 0 },
  ]);
});

test("Neo agent key: hold fires at the threshold, not on release", async () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  // Fire happens at HOLD_MS while still held — release must not send anything more.
  backend._onDown({ type: "button", index: 0 }); // → ACT06 (newTask)
  await waitForHold();
  assert.deepEqual(notes, [
    { k: "ACT06", act: 1 },
    { k: "ACT06", act: 0 },
  ]);
  backend._onUp({ type: "button", index: 0 });
  assert.deepEqual(notes, [
    { k: "ACT06", act: 1 },
    { k: "ACT06", act: 0 },
  ]);

  backend._onDown({ type: "button", index: 1 }); // → ACT09 (forkThread)
  await waitForHold();
  backend._onUp({ type: "button", index: 1 });

  backend._onDown({ type: "button", index: 2 }); // → ACT12 (archiveThread)
  await waitForHold();
  backend._onUp({ type: "button", index: 2 });

  assert.deepEqual(notes, [
    { k: "ACT06", act: 1 },
    { k: "ACT06", act: 0 },
    { k: "ACT09", act: 1 },
    { k: "ACT09", act: 0 },
    { k: "ACT12", act: 1 },
    { k: "ACT12", act: 0 },
  ]);
});

test("Neo agent slot 3 has no hold: even a long press just selects the agent", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  // Slot 3 carries no hold keycode, so press/release is plain agent select.
  backend._onDown({ type: "button", index: 3 });
  backend._onUp({ type: "button", index: 3 });

  assert.deepEqual(notes, [
    { k: "AG03", act: 1, ag: 3 },
    { k: "AG03", act: 0, ag: 3 },
  ]);
});

test("Neo MIC key is push-to-talk (press and release)", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT });
  const notes = capture(emulator);

  backend._onDown({ type: "button", index: 4 }); // MIC
  backend._onUp({ type: "button", index: 4 });

  assert.deepEqual(notes, [
    { k: "ACT10", act: 1 },
    { k: "ACT10", act: 0 },
  ]);
  assert.equal(backend._listening, false); // toggled true then false
});

test("offline: non-launcher keys send no HID; top row runs launchers", () => {
  const emulator = new CodexMicroEmulator();
  const launched = [];
  const backend = new StreamDeckBackend(emulator, {
    layout: NEO_LAYOUT,
    offlineLaunchers: [
      { id: "chatgpt", lucide: "sparkles", bg: { r: 1, g: 2, b: 3 }, launch: () => launched.push("chatgpt") },
      { id: "claude", lucide: "bot", bg: { r: 1, g: 2, b: 3 }, launch: () => launched.push("claude") },
      { id: "gemini", lucide: "gem", bg: { r: 1, g: 2, b: 3 }, launch: () => launched.push("gemini") },
      { id: "ghostty", lucide: "terminal", bg: { r: 1, g: 2, b: 3 }, launch: () => launched.push("ghostty") },
    ],
  });
  const notes = capture(emulator);

  assert.equal(backend._hostLive, false);
  // Bottom-row MIC: no host HID, not a launcher.
  backend._onDown({ type: "button", index: 4 });
  backend._onUp({ type: "button", index: 4 });
  assert.equal(notes.length, 0);

  backend._onDown({ type: "button", index: 0 });
  backend._onDown({ type: "button", index: 1 });
  backend._onDown({ type: "button", index: 2 });
  backend._onDown({ type: "button", index: 3 });
  // Release must not double-launch.
  backend._onUp({ type: "button", index: 0 });

  assert.deepEqual(launched, ["chatgpt", "claude", "gemini", "ghostty"]);
  assert.equal(notes.length, 0);
});

test("host activity marks the deck live; idle timeout disconnects", async () => {
  const emulator = new CodexMicroEmulator();
  const backend = new StreamDeckBackend(emulator, {
    layout: NEO_LAYOUT,
    hostIdleMs: 30,
  });
  // Wire the same listeners start() would (without opening hardware).
  emulator.on("request", backend._onRequest);
  emulator.on("lighting", backend._onLighting);

  assert.equal(backend._hostLive, false);
  await backend.noteHostActivity();
  assert.equal(backend._hostLive, true);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(backend._hostLive, false);

  // Explicit disconnect is immediate.
  await backend.noteHostActivity();
  assert.equal(backend._hostLive, true);
  await backend.setHostDisconnected();
  assert.equal(backend._hostLive, false);

  assert.ok(HOST_IDLE_MS > 0);
});

test("hostIdleMs 0 stays live until explicit disconnect (shim mode)", async () => {
  const emulator = new CodexMicroEmulator();
  const backend = new StreamDeckBackend(emulator, {
    layout: NEO_LAYOUT,
    hostIdleMs: 0,
  });

  await backend.setHostConnected();
  assert.equal(backend._hostLive, true);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(backend._hostLive, true); // no idle timeout
  await backend.setHostDisconnected();
  assert.equal(backend._hostLive, false);
});

test("hold bottom-right (row 2 last) returns to Main while host stays live", async () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT, hostIdleMs: 0 });
  const notes = capture(emulator);

  assert.equal(backend._uiMode, "micro");
  // Key 7 = CLICK on Neo — hold past HOLD_MS → Main, no HID click.
  backend._onDown({ type: "button", index: 7 });
  await waitForHold();
  assert.equal(backend._uiMode, "main");
  assert.equal(backend._hostLive, true);
  backend._onUp({ type: "button", index: 7 });
  assert.equal(notes.length, 0);
});

test("quick tap bottom-right still sends ENC_CLK", async () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: NEO_LAYOUT, hostIdleMs: 0 });
  const notes = capture(emulator);

  backend._onDown({ type: "button", index: 7 });
  backend._onUp({ type: "button", index: 7 });
  assert.equal(backend._uiMode, "micro");
  assert.deepEqual(notes, [
    { k: "ENC_CLK", act: 1 },
    { k: "ENC_CLK", act: 0 },
  ]);
});

test("on Main, ChatGPT returns to Micro when host is live (no relaunch)", async () => {
  const emulator = new CodexMicroEmulator();
  let launched = 0;
  const backend = liveBackend(emulator, {
    layout: NEO_LAYOUT,
    hostIdleMs: 0,
    offlineLaunchers: [
      { id: "chatgpt", lucide: "sparkles", bg: { r: 1, g: 2, b: 3 }, launch: () => launched++ },
      { id: "claude", lucide: "bot", bg: { r: 1, g: 2, b: 3 }, launch: () => launched++ },
    ],
  });

  await backend.showMainUi();
  assert.equal(backend._uiMode, "main");
  backend._onDown({ type: "button", index: 0 }); // ChatGPT
  assert.equal(backend._uiMode, "micro");
  assert.equal(launched, 0);

  await backend.showMainUi();
  backend._onDown({ type: "button", index: 1 }); // Claude still launches
  assert.equal(launched, 1);
});

test("on Main with host live, dial rotation does not send HID", () => {
  const emulator = new CodexMicroEmulator();
  const backend = liveBackend(emulator, { layout: PLUS_LAYOUT, hostIdleMs: 0 });
  const notes = capture(emulator);

  backend._uiMode = "main";
  backend._onRotate({ type: "encoder", index: PLUS_DIALS.reason }, 1);
  assert.equal(notes.length, 0);

  backend._uiMode = "micro";
  backend._onRotate({ type: "encoder", index: PLUS_DIALS.reason }, 1);
  assert.equal(notes.length, 1);
});
