// First Person - the view jumps into the driver's seat. The chase camera is replaced by one at eye height looking along the
// car's nose, the car itself is hidden, the minimap is gone, and a photo of a veiny forearm on a steering wheel (chaos/assets/cockpit.webp,
// transparent windshield) covers most of the picture.
//
// * Camera: chaosmod.CarPhysics.fpv (tools/carphysics.py, postCamera). It runs right after the game's own camera code, once per
//   game tick like the chase camera, so it doesn't lag. fpvAhead / fpvUp place the eyes relative to the car's origin; the bus and the
//   electric SUV sit differently, so those are set per body. The view follows the car's pitch on slopes (and tumbles with it in a
//   rollover) but doesn't bank. The lens is widened a little (Camera3D.zoom lower = wider), because the dashboard hides the sides.
// * Car: hidden by the same patch (CarPhysics.postLOD runs after the game's LOD pass, which is what shows the meshes, and turns the
//   player's car meshes off while fpv is on; the game shows them again by itself afterwards). Not game.setCarVisible: that shrinks the
//   meshes, and the game's physics reads the render object's transform, so a shrunk car accelerates at half rate or less.
// * Map: RGameClient.m_miniMap.visible = false, written every frame in case the game brings it back.
// * Cockpit: an <img> in #stage (play.html), over the game but under the chaos HUD. The photo is as wide as the player, its dash
//   line sits at DASH_TOP of the player's height, so the windshield is the top 45% of the picture. The stream overlay needs nothing.
//   Without #stage (another page) the view still changes, only the dashboard is missing.
// No rebuilt Ruffle needed, but the SWF must be patched with fpv (python tools/patch.py).

const ID = "first_person";
const ASSET = new URL("../assets/cockpit.webp", import.meta.url);
const FPV = { default: [20, 70], bus: [120, 112], electric: [20, 78] };   // [fpvAhead, fpvUp]
const PITCH = 0.28;                  // tilt down (tangent, ~16 degrees): a level view puts the horizon behind the dashboard
const ZOOM = 7;                      // the game's chase camera uses 10
const DASH_TOP = 0.45;               // where the dashboard's top edge sits, as a fraction of the player's height
const DASH_IN_IMAGE = 0.27;          // ... and where it is in the photo (582 x 706), as a fraction of the photo's height

let cockpit = null;                  // the one <img>, shared if the effect is somehow started twice

function showCockpit() {
  const stage = document.getElementById("stage");
  if (!stage || cockpit) return;
  cockpit = new Image();
  cockpit.src = ASSET.href;
  cockpit.alt = "";
  cockpit.draggable = false;
  Object.assign(cockpit.style, {
    position: "absolute", left: "0", width: "100%", height: "auto",
    top: `${DASH_TOP * 100}%`, transform: `translateY(-${DASH_IN_IMAGE * 100}%)`,
    pointerEvents: "none", zIndex: "4", userSelect: "none",
  });
  const hud = document.getElementById("chaos-hud");
  stage.insertBefore(cockpit, hud && hud.parentNode === stage ? hud : null);
}

function hideCockpit() {
  cockpit?.remove();
  cockpit = null;
}

/** Hides / shows the dashboard picture without removing it (the Grenade launcher's aiming camera is not in the cockpit). */
export function setCockpitHidden(hidden) {
  if (cockpit) cockpit.style.visibility = hidden ? "hidden" : "";
}

/** Eye position for the body the player is driving right now. */
function seat(ctx) {
  const on = (id) => ctx.engine.active.some((a) => a.effect.id === id);
  if (on("double_decker_bus")) return FPV.bus;
  if (on("electric_vehicle")) return FPV.electric;
  return FPV.default;
}

function apply(ctx) {
  const { bridge, game, state } = ctx;
  const [ahead, up] = seat(ctx);
  game.setPhysics("fpvAhead", ahead);
  game.setPhysics("fpvUp", up);
  game.setPhysics("fpvPitch", PITCH);
  game.setPhysics("fpv", true);
  const cam = game.client("m_View.camera");
  if (state.zoom == null) state.zoom = bridge.num(`${cam}.zoom`, 10);
  bridge.set(`${cam}.zoom`, ZOOM);
  bridge.set(game.client("m_miniMap.visible"), false);
}

export default {
  id: ID,
  name: "First Person",
  duration: 40,
  stack: "extend",           // triggered again while it runs: the time is added

  start(ctx) {
    ctx.state.zoom = null;
    showCockpit();
    apply(ctx);
  },

  tick(ctx) {
    apply(ctx);
  },

  stop(ctx) {
    const { bridge, game, state } = ctx;
    game.setPhysics("fpv", false);
    bridge.set(`${game.client("m_View.camera")}.zoom`, state.zoom ?? 10);
    bridge.set(game.client("m_miniMap.visible"), true);
    // The game's chase camera only moves when it is further from the car than its follow distance, otherwise it just turns to look
    // at the car, so it would stay parked in the driver's seat. Put it back at the chase position (200 behind, 200 up, plus 3 x speed).
    const num = (sub) => bridge.num(game.player(sub), NaN);
    const [dx, dz, lx, ly, lz] = [num("m_Direction.x"), num("m_Direction.z"), num("currState.loc.x"), num("currState.loc.y"), num("currState.loc.z")];
    const n = Math.hypot(dx, dz);
    if (n > 1e-6 && [lx, ly, lz].every(Number.isFinite)) {
      const back = 200 + 3 * (num("currState.vel.length") || 0);
      const cam = game.client("m_View.camera");
      bridge.set(`${cam}.x`, lx - (dx / n) * back);
      bridge.set(`${cam}.y`, ly + 200);
      bridge.set(`${cam}.z`, lz - (dz / n) * back);
    }
    hideCockpit();
  },
};
