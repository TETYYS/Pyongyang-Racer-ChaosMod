// Rendering shared by the in-game HUD (play.html) and the stream overlay
// (overlay.html). Both receive the same snapshot from ChaosEngine.snapshot().

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Time left in the current cycle, interpolated since the snapshot was taken. */
export function cycleRemaining(state) {
  if (!state || state.remainingMs == null) return 0;
  if (!state.running) return state.remainingMs;
  return Math.max(0, state.remainingMs - (Date.now() - state.sentAt));
}

export function effectRemaining(state, effect) {
  if (!state.running) return effect.remainingMs;
  return Math.max(0, effect.remainingMs - (Date.now() - state.sentAt));
}

/** Width (0..1) of the cycle timer bar. */
export function cycleFraction(state) {
  return state && state.cycleMs ? cycleRemaining(state) / state.cycleMs : 0;
}

/**
 * Vote options markup.
 * hidden: true -> don't reveal the options (streamer view).
 */
export function votesHtml(state, { hidden = false, title = true } = {}) {
  if (!state || !state.options) return "";
  const secs = Math.ceil(cycleRemaining(state) / 1000);
  if (state.mode !== "twitch") return ""; // nothing to vote on; the timer bar shows the countdown
  if (hidden) return ""; // streamer view: show nothing (the timer bar still counts down)
  const rows = state.options.map((o) => `
    <li class="cv-option">
      <span class="cv-fill" style="width:${o.pct}%"></span>
      <span class="cv-label">${o.label}</span>
      <span class="cv-name">${esc(o.name)}</span>
      <span class="cv-pct">${state.totalVotes ? o.pct + "%" : ""}</span>
    </li>`).join("");
  const head = title
    ? `<div class="cv-title">Type a number to vote · <b>${secs}s</b>${state.running ? "" : " <i>(paused)</i>"}</div>`
    : "";
  return `${head}<ol class="cv-options">${rows}</ol>
    <div class="cv-sub">${state.totalVotes} vote${state.totalVotes === 1 ? "" : "s"}${state.resolution === "proportional" ? " · weighted by votes" : ""}</div>`;
}

export function activeHtml(state) {
  if (!state || !state.active || !state.active.length) return "";
  return state.active.map((a) => {
    const left = effectRemaining(state, a);
    const frac = a.durationMs ? left / a.durationMs : 0;
    return `<div class="cv-active">
      <span class="cv-active-name">${esc(a.name)}</span>
      <span class="cv-active-time">${Math.ceil(left / 1000)}s</span>
      <span class="cv-active-bar" style="width:${(frac * 100).toFixed(1)}%"></span>
    </div>`;
  }).join("");
}

/** Base styles for the classes above; pages can override via CSS variables. */
export const VIEW_CSS = `
.cv-title { font-weight: 600; margin-bottom: 6px; }
.cv-title i { font-weight: 400; opacity: .75; }
.cv-sub { font-size: .8em; opacity: .75; margin-top: 4px; }
.cv-options { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.cv-option { position: relative; display: flex; align-items: center; gap: 8px; padding: 5px 8px;
  border-radius: 6px; background: var(--cv-row, rgba(0,0,0,.55)); overflow: hidden; }
.cv-fill { position: absolute; left: 0; top: 0; bottom: 0; background: var(--cv-accent, #f2a900);
  opacity: .35; transition: width .3s ease; }
.cv-label { position: relative; min-width: 1.6em; text-align: center; font-weight: 700;
  color: var(--cv-accent, #f2a900); }
.cv-name { position: relative; flex: 1; }
.cv-pct { position: relative; font-variant-numeric: tabular-nums; opacity: .9; }
.cv-active { position: relative; display: flex; justify-content: space-between; gap: 10px;
  padding: 4px 8px 6px; border-radius: 6px; background: var(--cv-row, rgba(0,0,0,.55));
  overflow: hidden; margin-bottom: 4px; }
.cv-active-time { font-variant-numeric: tabular-nums; opacity: .85; }
.cv-active-bar { position: absolute; left: 0; bottom: 0; height: 3px; background: var(--cv-accent, #f2a900); }
`;
