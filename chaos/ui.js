// In-page HUD (drawn over the game) and the settings panel under it.
// The panel markup lives in play.html; elements are found by data-attributes:
//   data-setting="key"    inputs bound to engine.settings[key]
//   data-action="name"    buttons
//   data-status="name"    status chips (bridge / twitch / obs)

import { votesHtml, activeHtml, cycleFraction, VIEW_CSS } from "./view.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

export class ChaosUI {
  constructor({ hud, panel }) {
    this.hud = hud;
    this.panel = panel;
    this.state = null;
    const style = document.createElement("style");
    style.textContent = VIEW_CSS;
    document.head.appendChild(style);
    this._buildHud();
  }

  setStatus(name, status, detail = "") {
    const el = this.panel.querySelector(`[data-status="${name}"]`);
    if (!el) return;
    el.dataset.state = status;
    el.querySelector(".chip-text").textContent = detail ? `${status} – ${detail}` : status;
  }

  // -- HUD --------------------------------------------------------------------------
  _buildHud() {
    this.hud.innerHTML = `
      <div class="hud-timer"><span></span></div>
      <div class="hud-votes"></div>
      <div class="hud-active"></div>
      <div class="hud-toast"></div>`;
    this.el = {
      timer: this.hud.querySelector(".hud-timer span"),
      votes: this.hud.querySelector(".hud-votes"),
      active: this.hud.querySelector(".hud-active"),
      toast: this.hud.querySelector(".hud-toast"),
    };
    const loop = () => {
      this._renderHud();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  _renderHud() {
    const s = this.state;
    if (!s) return;
    this.el.timer.style.width = (cycleFraction(s) * 100).toFixed(2) + "%";
    this.el.timer.parentElement.classList.toggle("paused", !s.running);
    const hidden = !this.engine.settings.showVotesInGame;
    // Re-render text at most ~10x per second; bars are cheap.
    const now = performance.now();
    if (!this._lastText || now - this._lastText > 100) {
      this._lastText = now;
      this.el.votes.innerHTML = votesHtml(s, { hidden });
      this.el.active.innerHTML = activeHtml(s);
    }
  }

  toast(text) {
    const t = this.el.toast;
    t.textContent = text;
    t.classList.remove("show");
    void t.offsetWidth; // restart animation
    t.classList.add("show");
  }

  // -- wiring -------------------------------------------------------------------------
  attach({ engine, twitch, publisher }) {
    this.engine = engine;
    this.twitch = twitch;
    this.publisher = publisher;

    engine.addEventListener("state", (e) => { this.state = e.detail; });
    engine.addEventListener("effectstart", (e) => this.toast(e.detail.name));
    twitch.addEventListener("status", (e) => this.setStatus("twitch", e.detail.status,
      e.detail.detail || (e.detail.channel ? "#" + e.detail.channel : "")));
    publisher.onObsStatus = (d) => this.setStatus("obs", d.status, d.detail);

    this._bindSettings();
    this._bindActions();
    this._renderEffects();
    this._updateOverlayUrl();
    this.panel.hidden = false;
  }

  _bindSettings() {
    const s = this.engine.settings;
    for (const input of this.panel.querySelectorAll("[data-setting]")) {
      const key = input.dataset.setting;
      if (input.type === "checkbox") input.checked = !!s[key];
      else if (input.type === "radio") input.checked = String(s[key]) === input.value;
      else input.value = s[key] ?? "";
      input.addEventListener("change", () => {
        let value;
        if (input.type === "checkbox") value = input.checked;
        else if (input.type === "number" || key === "frameRate") value = Number(input.value);
        else value = input.value.trim();
        if (input.type === "radio" && !input.checked) return;
        this.engine.updateSettings({ [key]: value });
        this._onSettingChanged(key);
      });
    }
    this._syncModeUi();
    // settings changed by the engine itself (the intro's difficulty choice sets cycleSeconds): show them in the boxes
    this.engine.addEventListener("settings", (e) => {
      for (const input of this.panel.querySelectorAll("[data-setting]")) {
        if (input === document.activeElement) continue;
        const v = e.detail[input.dataset.setting];
        if (input.type === "checkbox") input.checked = !!v;
        else if (input.type === "radio") input.checked = String(v) === input.value;
        else input.value = v ?? "";
      }
    });
  }

  _onSettingChanged(key) {
    const s = this.engine.settings;
    if (key === "mode" || key === "channel") {
      if (s.mode === "twitch" && s.channel) this.twitch.connect(s.channel);
      else this.twitch.disconnect();
      this._syncModeUi();
    }
    if (key.startsWith("obs")) {
      this.publisher.configureObs({ enabled: s.obsEnabled, url: s.obsUrl, password: s.obsPassword });
      this._updateOverlayUrl();
    }
  }

  _syncModeUi() {
    this.panel.classList.toggle("mode-twitch", this.engine.settings.mode === "twitch");
  }

  _bindActions() {
    const actions = {
      pause: (btn) => {
        this.engine.setPaused(!this.engine.manualPause);
        btn.textContent = this.engine.manualPause ? "Resume" : "Pause";
      },
      skip: () => this.engine.endCycle(),
      stopall: () => this.engine.stopAll(),
      "twitch-connect": () => {
        const s = this.engine.settings;
        if (s.channel) this.twitch.connect(s.channel);
      },
      "open-overlay": () => window.open("overlay.html", "chaosOverlay", "width=460,height=380"),
      "copy-overlay": async () => {
        const input = this.panel.querySelector("[data-overlay-url]");
        try {
          await navigator.clipboard.writeText(input.value);
          this.setFlash("Overlay URL copied");
        } catch (e) {
          input.type = "text";
          input.select();
        }
      },
    };
    this.panel.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const fn = actions[btn.dataset.action];
      if (fn) fn(btn);
      else if (btn.dataset.action === "run") this.engine.trigger(btn.dataset.effect);
    });
  }

  setFlash(text) {
    const el = this.panel.querySelector("[data-flash]");
    if (!el) return;
    el.textContent = text;
    clearTimeout(this._flashTimer);
    this._flashTimer = setTimeout(() => { el.textContent = ""; }, 2500);
  }

  _renderEffects() {
    const list = this.panel.querySelector("[data-effects]");
    const effects = [...this.engine.effects.values()];
    list.innerHTML = effects.map((e) => `
      <tr>
        <td><input type="checkbox" data-effect-toggle="${esc(e.id)}" ${this.engine.settings.disabled[e.id] ? "" : "checked"}
              aria-label="Enable ${esc(e.name)}"></td>
        <td><strong>${esc(e.name)}</strong></td>
        <td class="num">${e.duration ? e.duration + "s" : "instant"}</td>
        <td><button type="button" data-action="run" data-effect="${esc(e.id)}">Run</button></td>
      </tr>`).join("");
    list.addEventListener("change", (ev) => {
      const id = ev.target.dataset.effectToggle;
      if (!id) return;
      const disabled = { ...this.engine.settings.disabled };
      if (ev.target.checked) delete disabled[id];
      else disabled[id] = true;
      this.engine.updateSettings({ disabled });
    });
  }

  _updateOverlayUrl() {
    const s = this.engine.settings;
    const url = new URL("overlay.html", location.href);
    if (s.obsEnabled) {
      url.searchParams.set("obs", s.obsUrl);
      if (s.obsPassword) url.searchParams.set("pw", s.obsPassword);
    }
    const input = this.panel.querySelector("[data-overlay-url]");
    if (input) input.value = url.toString();
  }
}
