// WASD driving: W / A / S / D steer the car like the arrow keys.
//
// The game only reads the arrow keys (RGameClient.KeyMask), and Ruffle takes its keys from window keydown/keyup events, so each
// WASD press is answered with a matching arrow-key event dispatched on window (by physical key, so it also works on AZERTY etc.).
// The WASD event itself is left alone: effects that use WASD (the grenade launcher, SPAAG) still see it.
// Only while a race is on (when the chaos bridge is up), so typing in the game's own text fields is not turned into arrow keys;
// releases are always forwarded, so a key held across the end of a race cannot stay stuck.

const MAP = { KeyW: "ArrowUp", KeyS: "ArrowDown", KeyA: "ArrowLeft", KeyD: "ArrowRight" };
const KEY_CODES = { ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };

const isEditable = (t) => !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ""));
const held = new Set();             // WASD codes whose arrow is currently down

function racing() {
  try { return window.chaos ? !!window.chaos.game.isRacing() : true; } catch (err) { return true; }
}

function send(type, arrow, repeat) {
  window.dispatchEvent(new KeyboardEvent(type, {
    key: arrow, code: arrow, keyCode: KEY_CODES[arrow], which: KEY_CODES[arrow], repeat, bubbles: true, cancelable: true,
  }));
}

function onDown(e) {
  const arrow = MAP[e.code];
  if (!arrow || !e.isTrusted || e.ctrlKey || e.altKey || e.metaKey || isEditable(e.target)) return;
  if (!held.has(e.code) && !racing()) return;
  held.add(e.code);
  send("keydown", arrow, e.repeat);
}

function onUp(e) {
  const arrow = MAP[e.code];
  if (!arrow || !held.delete(e.code)) return;
  send("keyup", arrow, false);
}

function releaseAll() {
  for (const code of held) send("keyup", MAP[code], false);
  held.clear();
}

window.addEventListener("keydown", onDown, true);
window.addEventListener("keyup", onUp, true);
window.addEventListener("blur", releaseAll);
