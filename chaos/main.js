// Entry point: wires bridge, engine, effects, Twitch chat, overlay sync and UI.
// Everything is exposed on window.chaos for console tinkering, e.g.
//   chaos.bridge.get("RockRacer::GameCommon.GameClient.oil")
//   chaos.bridge.inspect("RockRacer::GameCommon.GameClient")
//   chaos.engine.trigger("fuel_leak")

import { Bridge } from "./bridge.js";
import { Game } from "./game.js";
import { ChaosEngine } from "./engine.js";
import { TwitchChat } from "./twitch.js";
import { StatePublisher } from "./sync.js";
import { ChaosUI } from "./ui.js";
import { horn } from "./horn.js";
import effects from "./effects/index.js";

export async function startChaos(player, { hud, panel }) {
  const ui = new ChaosUI({ hud, panel });
  ui.setStatus("bridge", "connecting", "waiting for the game");

  let bridge;
  try {
    bridge = await Bridge.attach(player);
  } catch (err) {
    ui.setStatus("bridge", "error", err.message);
    throw err;
  }
  ui.setStatus("bridge", "connected");

  const game = new Game(bridge);
  horn.attach(game);   // keeps the game's horn going while Space is held (see horn.js)
  const engine = new ChaosEngine({ bridge, game });
  for (const effect of effects) {
    try {
      engine.register(effect);
    } catch (err) {
      console.error("[chaos] could not register effect", effect, err);
    }
  }

  const twitch = new TwitchChat();
  twitch.addEventListener("message", (e) => engine.handleChat(e.detail.user, e.detail.text));

  const publisher = new StatePublisher(engine);
  ui.attach({ engine, twitch, publisher });

  const s = engine.settings;
  if (s.mode === "twitch" && s.channel) twitch.connect(s.channel);
  if (s.obsEnabled) publisher.configureObs({ enabled: true, url: s.obsUrl, password: s.obsPassword });

  game.applyMotion(engine.settings);
  engine.addEventListener("settings", (e) => game.applyMotion(e.detail));

  engine.start();
  window.chaos = { engine, bridge, game, horn, twitch, publisher, ui };
  return window.chaos;
}
