// Read-only Twitch chat client over Twitch's IRC WebSocket.
// Uses an anonymous "justinfan" login, so no OAuth token is needed to read chat.

const TWITCH_WS = "wss://irc-ws.chat.twitch.tv:443";

export class TwitchChat extends EventTarget {
  constructor() {
    super();
    this.channel = "";
    this.ws = null;
    this.status = "disconnected"; // disconnected | connecting | connected
    this._retry = 0;
    this._wanted = false;
    this._timer = null;
  }

  connect(channel) {
    channel = String(channel || "").trim().replace(/^#/, "").toLowerCase();
    if (!channel) return;
    this.disconnect();
    this.channel = channel;
    this._wanted = true;
    this._open();
  }

  disconnect() {
    this._wanted = false;
    clearTimeout(this._timer);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this._setStatus("disconnected");
  }

  _setStatus(s, detail = "") {
    this.status = s;
    this.dispatchEvent(new CustomEvent("status", { detail: { status: s, channel: this.channel, detail } }));
  }

  _open() {
    this._setStatus("connecting");
    const ws = new WebSocket(TWITCH_WS);
    this.ws = ws;
    ws.onopen = () => {
      ws.send("CAP REQ :twitch.tv/tags twitch.tv/commands");
      ws.send("PASS SCHMOOPIIE");
      ws.send("NICK justinfan" + Math.floor(10000 + Math.random() * 89999));
      ws.send("JOIN #" + this.channel);
    };
    ws.onmessage = (ev) => {
      for (const line of String(ev.data).split("\r\n")) {
        if (line) this._line(line);
      }
    };
    ws.onclose = () => {
      this.ws = null;
      if (!this._wanted) return;
      const delay = Math.min(30000, 1000 * 2 ** this._retry++);
      this._setStatus("connecting", `reconnecting in ${Math.round(delay / 1000)}s`);
      this._timer = setTimeout(() => this._open(), delay);
    };
  }

  _line(line) {
    // [@tags ]:prefix COMMAND params :trailing
    let tags = {};
    let rest = line;
    if (rest.startsWith("@")) {
      const sp = rest.indexOf(" ");
      for (const kv of rest.slice(1, sp).split(";")) {
        const i = kv.indexOf("=");
        tags[kv.slice(0, i)] = kv.slice(i + 1);
      }
      rest = rest.slice(sp + 1);
    }
    if (rest.startsWith("PING")) {
      this.ws?.send("PONG" + rest.slice(4));
      return;
    }
    let prefix = "";
    if (rest.startsWith(":")) {
      const sp = rest.indexOf(" ");
      prefix = rest.slice(1, sp);
      rest = rest.slice(sp + 1);
    }
    const trailingAt = rest.indexOf(" :");
    const trailing = trailingAt >= 0 ? rest.slice(trailingAt + 2) : "";
    const [command] = rest.split(" ");

    if (command === "001" || command === "ROOMSTATE") {
      if (this.status !== "connected") {
        this._retry = 0;
        this._setStatus("connected");
      }
    } else if (command === "NOTICE") {
      this._setStatus(this.status, trailing);
    } else if (command === "RECONNECT") {
      this.ws?.close();
    } else if (command === "PRIVMSG") {
      const login = prefix.split("!")[0];
      this.dispatchEvent(new CustomEvent("message", {
        detail: {
          user: tags["user-id"] || login,
          name: tags["display-name"] || login,
          text: trailing,
          tags,
        },
      }));
    }
  }
}
