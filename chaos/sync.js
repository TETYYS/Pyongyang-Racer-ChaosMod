// Moves chaos/vote state from the game page to overlay.html without any
// server of our own, so the mod can be hosted as plain static files.
//
// Two transports (the overlay listens on both):
//  * BroadcastChannel - same browser only (e.g. overlay opened as a popup and
//    captured with OBS "Window Capture"). Zero setup.
//  * OBS WebSocket (built into OBS 28+, Tools -> WebSocket Server Settings) -
//    the game page sends BroadcastCustomEvent, the overlay (an OBS Browser
//    Source) receives it as a CustomEvent. Works wherever the pages are hosted,
//    since both connect to OBS on the streamer's machine.

export const CHANNEL_NAME = "chaosmod-state";
const EVENT_TAG = "chaosmod";

// ---------------------------------------------------------------------------
// OBS WebSocket v5 client (just what we need)
// ---------------------------------------------------------------------------

export class ObsSocket extends EventTarget {
  constructor({ url = "ws://127.0.0.1:4455", password = "", subscribe = false } = {}) {
    super();
    this.url = url;
    this.password = password;
    this.subscribe = subscribe;
    this.ws = null;
    this.status = "disconnected";
    this._wanted = false;
    this._retry = 0;
    this._timer = null;
    this._reqId = 0;
  }

  connect() {
    this._wanted = true;
    this._open();
  }

  close() {
    this._wanted = false;
    clearTimeout(this._timer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this._setStatus("disconnected");
  }

  _setStatus(status, detail = "") {
    this.status = status;
    this.dispatchEvent(new CustomEvent("status", { detail: { status, detail } }));
  }

  _open() {
    this._setStatus("connecting");
    let ws;
    try {
      ws = new WebSocket(this.url, "obswebsocket.json");
    } catch (e) {
      this._setStatus("error", String(e.message || e));
      return;
    }
    this.ws = ws;
    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.op === 0) {               // Hello
        const d = { rpcVersion: 1, eventSubscriptions: this.subscribe ? 1 /* General */ : 0 };
        if (msg.d.authentication) {
          if (!this.password) {
            this._setStatus("error", "OBS asks for a password");
            this._wanted = false;
            ws.close();
            return;
          }
          d.authentication = await obsAuth(this.password, msg.d.authentication.salt, msg.d.authentication.challenge);
        }
        ws.send(JSON.stringify({ op: 1, d }));
      } else if (msg.op === 2) {        // Identified
        this._retry = 0;
        this._setStatus("connected");
      } else if (msg.op === 5 && msg.d.eventType === "CustomEvent") {
        const data = msg.d.eventData;
        if (data && data[EVENT_TAG]) {
          this.dispatchEvent(new CustomEvent("state", { detail: data.state }));
        }
      }
    };
    ws.onclose = (ev) => {
      this.ws = null;
      if (ev.code === 4009) {           // AuthenticationFailed
        this._wanted = false;
        this._setStatus("error", "wrong OBS WebSocket password");
        return;
      }
      if (!this._wanted) {
        this._setStatus("disconnected");
        return;
      }
      const delay = Math.min(15000, 1000 * 2 ** this._retry++);
      this._setStatus("connecting", `retrying in ${Math.round(delay / 1000)}s`);
      this._timer = setTimeout(() => this._open(), delay);
    };
  }

  broadcast(state) {
    if (this.status !== "connected" || !this.ws) return;
    this.ws.send(JSON.stringify({
      op: 6,
      d: {
        requestType: "BroadcastCustomEvent",
        requestId: "chaos" + (++this._reqId),
        requestData: { eventData: { [EVENT_TAG]: 1, state } },
      },
    }));
  }
}

async function obsAuth(password, salt, challenge) {
  const secret = b64(await sha256(password + salt));
  return b64(await sha256(secret + challenge));
}

function b64(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function sha256(text) {
  const data = new TextEncoder().encode(text);
  if (globalThis.crypto?.subtle) {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  }
  return sha256Fallback(data); // crypto.subtle is missing on plain-http non-localhost pages
}

function sha256Fallback(msg) {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = msg.length;
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6);
  padded.set(msg);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 4, len * 8);
  view.setUint32(padded.length - 8, Math.floor(len / 0x20000000));
  const W = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3);
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  H.forEach((v, i) => ov.setUint32(i * 4, v));
  return out;
}

// ---------------------------------------------------------------------------
// Publisher (game page side)
// ---------------------------------------------------------------------------

export class StatePublisher {
  constructor(engine) {
    this.engine = engine;
    this.channel = "BroadcastChannel" in window ? new BroadcastChannel(CHANNEL_NAME) : null;
    this.obs = null;
    this._lastSent = 0;
    this._pending = null;
    engine.addEventListener("state", (e) => this._queue(e.detail));
    window.addEventListener("pagehide", () => this._send({ offline: true, sentAt: Date.now() }));
  }

  configureObs({ enabled, url, password }) {
    if (this.obs) {
      this.obs.close();
      this.obs = null;
    }
    if (enabled && url) {
      this.obs = new ObsSocket({ url, password, subscribe: false });
      this.obs.addEventListener("status", (e) => this.onObsStatus?.(e.detail));
      this.obs.connect();
    } else {
      this.onObsStatus?.({ status: "disconnected", detail: "" });
    }
  }

  _queue(state) {
    // at most ~8 messages per second
    const now = performance.now();
    this._pending = state;
    if (now - this._lastSent >= 125) {
      this._flush();
    } else if (!this._flushTimer) {
      this._flushTimer = setTimeout(() => this._flush(), 125 - (now - this._lastSent));
    }
  }

  _flush() {
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    if (!this._pending) return;
    this._lastSent = performance.now();
    this._send(this._pending);
    this._pending = null;
  }

  _send(state) {
    try { this.channel?.postMessage(state); } catch (e) { /* ignore */ }
    try { this.obs?.broadcast(state); } catch (e) { /* ignore */ }
  }
}
