"""Drift + rollover physics for the chaos mod (compiled to AVM2 by avm2dsl).

How the original game moves a car (player.RCar, 12 ticks per second):
    Tick():  steer (pose.y += m_Handle * speedFactor * m_TurnFact)
             SetCarPose(): loc += vel, stick to terrain, render pose from the
                           terrain normal -> SetRenderObjectPose(roll, yaw, pitch)
                           and SetRenderObjectLoc()
             m_Direction = the render object's forward axis
             VelocityControl(): add throttle along m_Direction, then split vel
                           into forward + sideways parts, forward *= 1 - m_RollFric,
                           sideways *= (1 - m_DragFric) * m_CentFact, clamp speed.
    Car-car bumps: CollisionProc() pushes vel along the line between the cars.

So the tyres never run out of grip: however fast you go, most of the sideways
velocity is deleted every tick. This module adds a grip limit on top:

* Grip. After VelocityControl we measure the sideways impulse the game just
  applied (J). In vanilla play J <= speed * sin(max yaw per tick), and speed is
  capped at m_MaxVel + accel pad / autopilot / booster bonus. The grip limit is
  that bound at the car's *original* top speed, steering and bonus values
  (whichever bonuses are active right now), plus a 25% margin - so without
  chaos effects the game's own result is always kept, while anything that
  raises speed or steering past vanilla can break traction. Above the limit
  the tyres saturate: only `grip` worth of sideways speed is removed and the
  rest carries on as a slide (drift). Sliding grip is lower (kineticGrip) until
  the slide has been caught.
* Bumps. Hits with a closing speed under bumpSlideMin x top speed stay vanilla.
  Harder ones may slide, add yaw spin from where the car was hit, and very
  hard side hits add roll.
* Rollover. A violent slide (J far above the grip limit, worse on grass, sand,
  mud and mountain) or a hard side hit rolls the body. Below tipAngle it
  springs back; past it gravity takes over. Once on its side the car tumbles
  while it still slides sideways, then settles on its wheels (drive on), side
  or roof. Upside down or on its side it rights itself after restTicks.
  Controls are locked while it is over.

All per-car state lives in a plain Object stored in the new RCar slot
`chaosPhys`; the player's is also in CarPhysics.player for the JS side.
Tunables are static fields of chaosmod.CarPhysics, e.g. from the console:
    chaos.bridge.set("chaosmod.CarPhysics::enabled", false)
"""
import math as _math
from avm2dsl import Fn, GCall, Lex, Math, New, NewObject, Self, StaticClass, is_  # noqa: F401
from swfabc import (MethodBody, MethodInfo, Multiname, Trait, MN_QNAME, NS_PACKAGE,
                    TRAIT_METHOD, TRAIT_SLOT, assemble)

PACKAGE, CLASS = "chaosmod", "CarPhysics"

TUNABLES = dict(
    enabled=True,
    # smooth motion (render interpolation, see smoothFrame): the game moves everything 12 times a second but draws 20 frames a second, so
    # each drawn frame shows the car between its last two tick poses instead of the last one (the picture runs one tick, 83 ms, behind
    # the physics; the physics itself is untouched). smoothSnap: a car that moved further than this in one tick (a reset) is not slid.
    smooth=True,
    smoothSnap=1500,
    # frames drawn per second (stage.frameRate; 0 = the SWF's own 20). The game's 12 ticks a second don't change.
    frameRate=0,
    # first-person view (the First Person effect): after the game's own chase camera has been placed, the camera is moved to
    # the driver's seat, fpvAhead units ahead of the car's origin and fpvUp above its position, looking along the car's nose (tilted down by fpvPitch)
    fpv=False,
    fpvAhead=20,
    fpvUp=70,
    fpvPitch=0,            # tangent of how far the view is tilted down from the nose direction (the dashboard hides the lower half)
    # dolly zoom (the NOS Nitro effect): camFov scales the lens (< 1 = wider field of view; Camera3D.zoom / focus do nothing here: the
    # game projects through its own ProjectUV, a fixed flash.geom PerspectiveProjection matrix, which is scaled instead), and camDolly
    # moves the chase camera that fraction of the way towards the point it looks at (the car). camDolly = 1 - camFov keeps the car the same
    # size while the world around it rushes away. The camera move is applied after the game's camera code and taken off again before the
    # next one (it never builds up); both work while the game is paused (the frame rate then stays up, see preLoop). No dolly in first person.
    camDolly=0,
    camFov=1,
    # one-shot kick (the NOS Nitro effect): set to a multiple of the player's base top speed, the next VelocityControl ends with that much
    # speed added at LAUNCH_ANGLE (15) degrees above the horizon: forward along the nose and up. The setting is zeroed again when it has been applied. The car is then
    # airborne (state.air) until it comes down: groundVel / postTick don't pull it back onto the ground meanwhile.
    launch=0,
    # free camera (the "Flying american junk" effect, which follows the player on foot): after the game's own camera code the camera is put
    # at (camPX, camPY, camPZ) looking at (camLX, camLY, camLZ), whatever the car is doing. Works while the game is paused (the frame rate
    # stays up, see preLoop). Set `camFree` false and the chase camera carries on from wherever the camera was left.
    camFree=False,
    camPX=0,
    camPY=0,
    camPZ=0,
    camLX=0,
    camLY=0,
    camLZ=0,
    # the player's whole car (body and wheels) is hidden by postLOD, without touching the render objects' scale (see game.setCarVisible)
    hideCar=False,
    # the player's rolling drag is multiplied by this right before VelocityControl. (Tick
    # rewrites m_RollFric from the terrain every tick, so it can't be changed from outside.)
    # Drag against acceleration sets the speed a car really reaches (m_Accel 20, m_RollFric
    # 0.05 gives ~380), so < 1 lets it get close to a raised m_MaxVel.
    rollFricScale=1,
    # grip
    gripMargin=1.25,       # grip limit vs. the largest sideways impulse of normal driving
    kineticGrip=0.7,       # grip while already sliding (fraction of the limit)
    slideScrub=0.02,       # forward speed lost per tick while sliding
    # roll from slides
    rollStart=1.5,         # J / grip above which a slide starts to tip the car
    rollGain=10,           # degrees/tick of roll speed per unit of (J / grip - rollStart)
    terrainTrip=1.6,       # roll multiplier on grass / sand / mud / mountain
    # body roll dynamics (degrees, per tick)
    tipAngle=55,
    rollSpring=0.25,
    rollDamp=0.6,
    fallAccel=12,
    tumbleRate=0.25,
    maxTumble=45,
    overFriction=0.85,     # velocity kept per tick while on the side / roof
    settleSpeed=0.06,      # x top speed: below this sideways speed the car stops tumbling
    restTicks=18,          # ticks lying on side/roof before it rights itself (1.5 s)
    recoverStep=20,        # degrees per tick while righting
    rollSign=-1,           # direction of the visual roll (flip if cars lean the wrong way)
    # bumps (closing speed as a multiple of the car's base top speed)
    bumpSlideMin=0.4,
    bumpRollMin=1.2,
    bumpSpin=12,
    bumpRoll=45,
    maxSpin=30,
    spinDecayGrip=0.6,
    spinDecaySlide=0.85,
    # oversteer: while sliding, the tail steps out and the nose keeps rotating
    # into the turn (yaw deg/tick per unit of sideways slide / grip). 0 = off.
    oversteer=0,
    # continuous slip (slippery road): every tick, give back this fraction of the
    # sideways velocity the game would have removed. Works at any steering angle,
    # no threshold; the leftover slide still decays every tick, so it's recoverable.
    # 0 = vanilla, 1 = frictionless.
    slip=0,
    # slip builds with speed (tyres slip much less at a crawl): the fraction of
    # `slip` that applies is slipLow at a standstill and 1 from slipSpeed x top speed
    # up. It never reaches 0, so the effect is active at any steering angle.
    slipLow=0.25,
    slipSpeed=0.6,
    # counter-steer assist: steering toward the slide (nose back to the travel direction)
    # gives grip back, and fades the tail-out pull, in proportion to the steering angle.
    # Passive slides (hands off, or steering the wrong way) are not affected.
    counterAssist=0.8,     # 0 = none, 1 = full grip at counterHandle
    counterHandle=8,       # |m_Handle| (max 70) at which the assist is at full strength (the handle builds slowly)
    # the tail-out pull only acts on the part of the slide beyond this (x top speed), so a
    # slide caught within a few degrees stays caught instead of snowballing
    slipYawDead=0.07,
    # nose rotation into the slide, deg/tick at a sideways speed equal to top speed
    # (only while slip > 0). Each tick the slide grows by about 1.75% of itself per
    # unit of slipYaw, so it overtakes the self-correction of ~(1 - slip) * 80% per
    # tick: the slide keeps building until the driver counter-steers.
    slipYaw=0,
    slipDust=0.08,         # sideways speed (x top speed) above which dust and squeal play
    # rollover from drift angle (angle between where the car points and where it
    # travels). Vanilla driving stays within a few degrees, so this never fires there.
    driftTipAngle=18,      # degrees; beyond this the car leans into the slide, and goes over a few degrees later
    driftTipGain=1.8,      # roll speed (deg/tick) per degree beyond driftTipAngle
    driftTipSpeed=0.3,     # only above this fraction of top speed (slow slides don't tip)
    driftTipLoad=140,      # tip load (deg-ticks) after which the full lean torque applies
    driftTipFull=0.65,     # load charges at full rate from this fraction of top speed (slower: x speed^2)
    driftTipDecay=0.9,     # tip load kept per tick once the drift is back under the tip angle
    # overspeed rollover: speed as a multiple of the normal cap (top speed + bonuses) above
    # which steering starts to lean the car, and the roll speed (deg/tick) per unit of
    # excess x steering lock. The roll springs hold up to ~4x the torque in degrees, and it
    # goes over past tipAngle (55): about 1.5x top speed at full lock, ~1.8x at half lock.
    overspeedStart=1.25,
    overspeedTip=50,
)

DEG = 0.017453292519943295
LAUNCH_ANGLE = 15                    # degrees above the horizon the `launch` kick points (forward along the nose and up)
LAUNCH_COS, LAUNCH_SIN = _math.cos(LAUNCH_ANGLE * DEG), _math.sin(LAUNCH_ANGLE * DEG)
SLIDE_TERRAINS = (4, 6, 100, 101)   # Const.RTerrainType GRASS, SAND_ROAD, MUD_ROAD, MOUNT

# RCar methods wrapped by the patch: name -> (pre hook, post hook).
# "ROLL" = pass the first argument through CarPhysics.rollFor(this, arg).
HOOKS = {
    ("player.RCar", "Tick"): ("preTick", "postTick"),
    ("player.RCar", "VelocityControl"): ("preVelocity", "postVelocity"),
    ("player.RCar", "SetRenderObjectLoc"): ("preLoc", "postLoc"),
    ("player.RCar", "CollisionProc"): (None, "postCollision"),
    ("player.RCar", "SetRenderObjectPose"): ("ROLL", None),   # first argument goes through rollFor()
    ("player.RGameClient", "CameraControlLoop"): ("preCamera", "postCamera"),
    # the game sets each mesh's visibility in LODLoop, after the camera: the first-person view hides the player's car here
    ("player.RGameClient", "LODLoop"): (None, "postLOD"),
    # counts fuel barrels picked up (RGameClient.addOil is only called for a collected barrel)
    ("player.RGameClient", "addOil"): (None, "postAddOil"),
    # the pause / game-over "Restart" button: the game only repositions the cars, the steering lock and this mod's state need clearing
    ("player.RGameClient", "RestartFunc"): (None, "postRestart"),
    # smooth motion (render interpolation): poses recorded after every tick, and put back after every drawn frame
    ("player.RGameClient", "RefreshGame"): (None, "postRefresh"),
    ("player.RGameClient", "Loop"): ("preLoop", "postLoop"),
    # per-frame counters and animations that the game wrote for 20 frames a second: with a higher frameRate (during the race) they
    # are only run 20 times a second ("GATE": the original is called only when CarPhysics.gate20(this) says so)
    ("ui.RGuideWindow", "loop"): ("GATE", None),        # the policewoman's message timer (`time`, frames)
    ("ui.RInfoWindow", "loop"): ("GATE", None),         # the info pop-up's delay (`delayframe`)
    ("player.RSea", "UVAnimation"): ("GATE", None),     # water / terrain / sky texture scrolling, a fixed step per call
    ("player.RTerrain", "UVAnimation"): ("GATE", None),
    ("object.RSky", "UVAnimation"): ("GATE", None),
}
STATE_SLOT = "chaosPhys"


def build_class(b, pub_ns) -> StaticClass:
    C = StaticClass(b, pub_ns, CLASS, PACKAGE)
    T = {k: C.slot(k, v) for k, v in TUNABLES.items()}
    C.slot("player", None)
    C.slot("barrels", None)          # barrels made by spawnBarrel, for clearBarrels
    C.slot("traffic", None)          # traffic car meshes made by spawnTraffic
    C.slot("props", None)            # flat-coloured meshes made by spawnProp (pot holes)
    C.slot("trafficVel", None)       # [vx, vz, ...] per traffic mesh, units/s (setVel / stepKin)
    C.slot("trafficMats", None)      # BitmapMaterials made by makeTrafficMat (the car colour atlases the page sends over)
    C.slot("propVel", None)          # the same for props
    C.slot("kinTick", None)          # RGameClient.preticktime at the last stepKin
    C.slot("oilPickups", 0)          # number of fuel barrels the game has picked up so far (see postAddOil)
    C.slot("frames", 0)              # frames drawn so far (RGameClient.Loop calls), for measuring the frame rate
    C.slot("frameMs", 0)             # smoothed time one RGameClient.Loop call takes (ticks + camera + drawing), ms
    C.slot("loopT0", 0)
    C.slot("baseFrameRate", None)    # the SWF's own frame rate (20), put back outside the race
    C.slot("gateTimes", None)        # Dictionary: per-frame game object -> when gate20 last let it run
    C.slot("propTrue", None)         # [mesh, x, z, ...]: moving props / traffic cars drawn where they were, put back after drawing
    C.slot("fovApplied", 1)          # the lens scale (camFov) applied to fovProj's matrix
    C.slot("fovProj", None)          # the camera's ProjectUV it was applied to (a new race has a new camera, with a normal lens)
    RObjectType = Lex("Const::RObjectType")
    GameCommon = Lex("RockRacer").GameCommon

    # ---- stateOf(car): per-car state, created on first use ---------------------------
    f = C.static_method("stateOf", ["car"], returns=True)
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.eq(None)):
        f.set(s, NewObject())
        for k in ("roll", "rollVel", "spin", "over", "rest", "locAdj", "renderLift", "camAdj", "fx", "J", "lat", "drift", "yawAdd", "tipLoad", "saveMax",
                  "pvx", "pvz", "saveTurn", "saveAccel", "saveBoost"):
            f.set(getattr(s, k), 0)
        for k in ("sliding", "bumpGrip", "locked", "lockedVC", "air"):
            f.set(getattr(s, k), False)
        base = f.var("base", car.m_MaxVel)
        with f.if_((base > 0).not_()):
            f.set(base, 300)
        f.set(s.baseMaxVel, base)
        f.set(s.baseAccel, car.m_Accel)
        f.set(s.prevCap, base)
        turn = f.var("turn", (car.m_MaxHandle + car.m_Steer) * car.m_TurnFact)
        with f.if_((turn > 0).not_()):
            f.set(turn, 8)
        with f.if_(turn > 60):
            f.set(turn, 60)
        # sideways impulse per tick per unit of speed at full steering lock
        f.set(s.turnSin, Math.sin(turn * DEG))
        f.set(s.grip, base * s.turnSin * T["gripMargin"])
        f.set(s.hw, 60)
        f.set(s.minY, 0)
        f.set(s.maxY, 70)
        f.do(Self.measure(car, s))
        f.set(car.chaosPhys, s)
    with f.if_(car.m_ObjType.eq(RObjectType.PLAYERCAR)):
        f.set(Self.player, s)
    f.ret(s)

    # ---- measure(car, s): body size for the roll pivot -----------------------------------
    f = C.static_method("measure", ["car", "s"])
    car, s = f.params
    bb = f.var("bb", car.m_renderObject.geometry.aabb)
    hw = f.var("hw", Math.max(Math.abs(bb.minX), Math.abs(bb.maxX)))
    with f.if_((hw > 1).and_(hw < 2000)):
        f.set(s.hw, hw)
    with f.if_(bb.maxY > bb.minY):
        f.set(s.minY, bb.minY)
        f.set(s.maxY, bb.maxY)

    # ---- reset(s) ----------------------------------------------------------------------------
    f = C.static_method("reset", ["s"])
    s, = f.params
    for k in ("roll", "rollVel", "spin", "over", "rest", "yawAdd", "tipLoad"):
        f.set(getattr(s, k), 0)
    f.set(s.sliding, False)
    f.set(s.bumpGrip, False)
    f.set(s.air, False)

    # ---- postRestart(client): after the game's "Restart" button (RGameClient.RestartFunc) ----------------------------------------
    # RestartFunc only puts each car back on the grid (SetLoc, pose.y, vel = 0, no bonus / AI throttle). Everything else of the
    # race that ended stays: the steering lock (m_Handle only recentres in proportion to the speed, so a parked car keeps it: after
    # steering into a wall the restarted car veered off by itself on the first touch of the throttle and left / right seemed
    # to do the opposite for a moment), the key-mask flag of the steering and all of this mod's per-car state: a roll or flip in
    # progress (the car lay on its side on the grid), spin, drift, slide. A new race is meant to be a clean start, as ReturnToTrack
    # (which zeroes m_Handle and calls reset via isCarStop) already is.
    f = C.static_method("postRestart", ["client"])
    client, = f.params
    cars = f.var("cars", client.m_CarList)
    car = f.var("car", None)
    s = f.var("s", None)
    i = f.var("i", 0)
    with f.while_(i < cars.length):
        f.set(car, cars[i])
        with f.if_(car.ne(None)):
            f.set(car.m_Handle, 0)
            f.set(car.m_bHandleMark, 0)
            f.set(s, car.chaosPhys)
            with f.if_(s.ne(None)):
                with f.if_(s.locked):                    # steering / throttle held back by a roll in progress: give them back
                    f.set(car.m_TurnFact, s.saveTurn)
                    f.set(s.locked, False)
                with f.if_(s.lockedVC):
                    f.set(car.m_bAccel, s.saveAccel)
                    f.set(car.m_BoosterAcc, s.saveBoost)
                    f.set(s.lockedVC, False)
                f.do(Self.reset(s))
                for k in ("J", "lat", "drift"):
                    f.set(getattr(s, k), 0)
        f.add(i, 1)

    # ---- blocked(x, z): is that spot off the mapped ground (OUT = 14, WATER = 200)? ------------------
    f = C.static_method("blocked", ["x", "z"], returns=True)
    bx, bz = f.params
    tt = f.var("tt", GameCommon.GameClient.m_Terrain.GetTerrainType(bx, bz))
    f.ret(tt.eq(14).or_(tt.eq(200)))

    # ---- Tick wrapper: yaw spin, steering lock while overturned ---------------------------------
    f = C.static_method("preTick", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.locked)):          # a previous postTick was skipped
        f.set(car.m_TurnFact, s.saveTurn)
        f.set(s.locked, False)
    with f.if_(T["enabled"].not_()):
        with f.if_(s.ne(None)):
            f.do(Self.reset(s))
        f.ret()
    f.set(s, Self.stateOf(car))
    with f.if_(car.isCarStop.or_(car.isCarOut)):    # being put back on the track
        f.do(Self.reset(s))
        f.ret()
    with f.if_(s.spin.ne(0)):
        f.add(car.currState.pose.y, s.spin)
    with f.if_(s.yawAdd.ne(0)):                      # slip tail-out (no dead zone, see postVelocity)
        f.add(car.currState.pose.y, s.yawAdd)
    with f.if_(s.over > 0):
        f.set(s.saveTurn, car.m_TurnFact)
        f.set(car.m_TurnFact, 0)
        f.set(s.locked, True)

    # ---- groundVel(car): make the next move end on the ground ---------------------------------------
    # Stick to the ground. VelocityControl points the velocity along the body (m_Direction, pitched by the slope it is on), and
    # SetCarPose counts the car as airborne (no throttle, no steering, gravity only 15 units/tick) as soon as loc + vel is above the
    # ground at all, so over every crest of the Nuerburgring it left the road and was drawn floating. Nothing in the mod launches the
    # car, so if the next move would end up to 12 m above the ground there, vel.y is set to land exactly on it: SetCarPose then snaps
    # to the ground and places the drawn car there in the same tick (the old fix in postTick only moved it after it was drawn).
    f = C.static_method("groundVel", ["car"])
    car, = f.params
    with f.if_(car.m_ObjType.ne(RObjectType.PLAYERCAR).or_(car.isCarOut)):
        f.ret()
    loc = f.var("loc", car.currState.loc)
    v = f.var("v", car.currState.vel)
    nx = f.var("nx", loc.x + v.x)
    nz = f.var("nz", loc.z + v.z)
    with f.if_(Self.blocked(nx, nz)):                # off the mapped ground: no height data there
        f.ret()
    gh = f.var("gh", GameCommon.GameClient.m_Terrain.GetHeightInfo(nx, nz))
    ny = f.var("ny", loc.y + v.y)
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.air)):              # launched (launchKick): flying until the move would end on the ground
        with f.if_(ny > gh):
            f.ret()
        f.set(s.air, False)
        with f.if_(s.saveMax > 0):                   # landed: the normal speed cap again
            f.set(car.m_MaxVel, s.saveMax)
            f.set(s.saveMax, 0)
    with f.if_((ny > gh).and_(ny < gh + 3000)):
        f.set(v.y, gh - loc.y)

    # ---- launchKick(car): the one-shot kick of `launch` (see TUNABLES), LAUNCH_ANGLE degrees up from forward ------------------
    # The game clamps the whole velocity vector (y included) to its speed cap (m_MaxVel + bonuses) in every VelocityControl, which would
    # scale the kick away again (a car at top speed would only get a hop). So m_MaxVel is raised for as long as the car flies, and put
    # back (s.saveMax) when it lands (groundVel) or is reset.
    f = C.static_method("launchKick", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.air.not_()).and_(s.saveMax > 0)):
        f.set(car.m_MaxVel, s.saveMax)
        f.set(s.saveMax, 0)
    with f.if_((T["launch"] > 0).not_().or_(car.m_ObjType.ne(RObjectType.PLAYERCAR)).or_(car.isCarOut)):
        f.ret()
    with f.if_(s.eq(None)):
        f.ret()
    d = f.var("d", car.m_Direction)
    n = f.var("n", Math.sqrt(d.x * d.x + d.z * d.z))
    with f.if_((n > 0.000001).not_()):
        f.ret()
    sp = f.var("sp", T["launch"] * s.baseMaxVel)
    v = f.var("v", car.currState.vel)
    f.add(v.x, d.x / n * sp * LAUNCH_COS)
    f.add(v.z, d.z / n * sp * LAUNCH_COS)
    f.add(v.y, sp * LAUNCH_SIN)
    with f.if_(s.saveMax.eq(0)):
        f.set(s.saveMax, car.m_MaxVel)
    f.set(car.m_MaxVel, Math.max(car.m_MaxVel, Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) + 50))
    f.set(s.air, True)
    f.set(car.m_bFlying, True)
    f.set(T["launch"], 0)

    f = C.static_method("postTick", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.locked)):
        f.set(car.m_TurnFact, s.saveTurn)
        f.set(s.locked, False)
    # safety net for whatever groundVel could not foresee (a teleport, a kick): back onto the ground within 12 m
    with f.if_(car.m_ObjType.eq(RObjectType.PLAYERCAR).and_(s.ne(None).and_(s.air).not_())):
        gh = f.var("gh", GameCommon.GameClient.m_Terrain.GetHeightInfo(car.currState.loc.x, car.currState.loc.z))
        with f.if_((car.currState.loc.y > gh).and_(car.currState.loc.y < gh + 3000)):
            f.set(car.currState.loc.y, gh)
            f.set(car.currState.vel.y, 0)
            f.set(car.m_bFlying, False)
            f.do(Self.groundVel(car))

    # ---- VelocityControl wrapper: grip limit, slides, roll -----------------------------------------
    f = C.static_method("preVelocity", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(T["enabled"].not_().or_(s.eq(None))):
        f.ret()
    with f.if_(car.m_ObjType.eq(RObjectType.PLAYERCAR)):
        f.set(car.m_RollFric, car.m_RollFric * T["rollFricScale"])
    f.set(s.pvx, car.currState.vel.x)
    f.set(s.pvz, car.currState.vel.z)
    with f.if_(s.over > 0):                          # no throttle while on the side / roof
        f.set(s.saveAccel, car.m_bAccel)
        f.set(s.saveBoost, car.m_BoosterAcc)
        f.set(car.m_bAccel, 0)
        f.set(car.m_BoosterAcc, 0)
        f.set(s.lockedVC, True)

    f = C.static_method("postVelocity", ["car"])
    car, = f.params
    f.do(Self.gripVelocity(car))
    f.do(Self.launchKick(car))
    f.do(Self.groundVel(car))

    f = C.static_method("gripVelocity", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.eq(None)):
        f.ret()
    with f.if_(s.lockedVC):
        f.set(car.m_bAccel, s.saveAccel)
        f.set(car.m_BoosterAcc, s.saveBoost)
        f.set(s.lockedVC, False)
    f.set(s.yawAdd, 0)
    with f.if_(T["enabled"].not_()):
        f.ret()
    d = f.var("d", car.m_Direction)
    fx = f.var("fx", d.x)
    fz = f.var("fz", d.z)
    n = f.var("n", Math.sqrt(fx * fx + fz * fz))
    with f.if_((n > 0.000001).not_()):
        f.ret()
    f.set(fx, fx / n)
    f.set(fz, fz / n)
    # right-hand side of the car in the ground plane is (fz, -fx)
    latOld = f.var("latOld", s.pvx * fz - s.pvz * fx)
    with f.if_(s.over > 0):
        f.do(Self.overturned(car, s, latOld))
        f.ret()
    v = f.var("v", car.currState.vel)
    vx = f.var("vx", v.x)
    vz = f.var("vz", v.z)
    latNew = f.var("latNew", vx * fz - vz * fx)
    # vanilla speed cap right now: base top speed + active pad/autopilot/booster bonus,
    # each limited to its original strength (VelocityControl's clamp, see module doc)
    bonus = f.var("bonus", Math.max(Math.min(car.m_BonusVel, 160), Math.min(car.m_BonusAcc, 15) * 20))
    boost = f.var("boost", Math.min(car.m_BoosterAcc, s.baseAccel) * 20)
    cap = f.var("cap", s.baseMaxVel + Math.max(bonus, 0) + Math.max(boost, 0))
    with f.if_((cap > 0).not_()):
        f.set(cap, s.baseMaxVel)
    capUse = f.var("capUse", Math.max(cap, s.prevCap))   # speed may still be above a cap that just dropped
    f.set(s.prevCap, cap)
    grip = f.var("grip", capUse * s.turnSin * T["gripMargin"])
    J = f.var("J", 0)
    f.set(s.lat, latNew)
    with f.if_(car.m_bFlying):
        f.set(s.sliding, False)
    with f.else_():
        with f.if_(T["slip"] > 0):
            # restore part of what VelocityControl just removed from the sideways velocity
            spd0 = f.var("spd0", Math.sqrt(vx * vx + vz * vz))
            ramp = f.var("ramp", spd0 / (s.baseMaxVel * T["slipSpeed"]))
            with f.if_(ramp > 1):
                f.set(ramp, 1)
            # steering toward the slide (right = +handle, lat > 0 = sliding right of the nose)
            ca = f.var("ca", Math.min(1, Math.abs(car.m_Handle) / T["counterHandle"]) * T["counterAssist"])
            with f.if_((car.m_Handle * latOld > 0).not_().or_(Math.abs(latOld) < 3)):
                f.set(ca, 0)
            back = f.var("back", (latOld - latNew) * T["slip"] * (T["slipLow"] + (1 - T["slipLow"]) * ramp) * (1 - ca))
            f.set(vx, vx + back * fz)
            f.set(vz, vz - back * fx)
            f.set(latNew, latNew + back)
            f.set(v.x, vx)
            f.set(v.z, vz)
            f.set(s.lat, latNew)
            with f.if_(T["slipYaw"].ne(0)):
                # applied by preTick next tick; proportional to the slide, so it
                # reinforces it (oversteer) until the driver counter-steers
                ex = f.var("ex", Math.abs(latNew) - s.baseMaxVel * T["slipYawDead"])
                with f.if_(ex < 0):
                    f.set(ex, 0)
                with f.if_(latNew < 0):
                    f.set(ex, -ex)
                f.set(s.yawAdd, -T["slipYaw"] * ex / s.baseMaxVel * (1 - ca))
                with f.if_(s.yawAdd > T["maxSpin"]):
                    f.set(s.yawAdd, T["maxSpin"])
                with f.if_(s.yawAdd < -T["maxSpin"]):
                    f.set(s.yawAdd, -T["maxSpin"])
            with f.if_(Math.abs(latNew) > s.baseMaxVel * T["slipDust"]):
                f.add(s.fx, 1)
                with f.if_(s.fx >= 3):
                    f.set(s.fx, 0)
                    f.do(Self.slideFx(car))
        imp = f.var("imp", latNew - latOld)
        f.set(J, Math.abs(imp))
        limit = f.var("limit", grip)
        with f.if_(s.sliding):
            f.set(limit, grip * T["kineticGrip"])
        with f.if_(s.bumpGrip):                       # gentle bump: keep vanilla handling
            f.set(limit, J + 1)
        f.set(s.bumpGrip, False)
        with f.if_(J > limit):
            latFinal = f.var("latFinal", latOld - limit)
            with f.if_(imp > 0):
                f.set(latFinal, latOld + limit)
            dl = f.var("dl", latFinal - latNew)
            f.set(vx, vx + dl * fz)
            f.set(vz, vz - dl * fx)
            scrub = f.var("scrub", (vx * fx + vz * fz) * T["slideScrub"])
            f.set(vx, vx - scrub * fx)
            f.set(vz, vz - scrub * fz)
            f.set(v.x, vx)
            f.set(v.z, vz)
            f.set(s.sliding, True)
            f.set(s.lat, latFinal)
            # sliding to the right (lat > 0) after a left turn: the tail swings out
            # and the nose turns further left (yaw toward -right = negative spin)
            with f.if_(T["oversteer"].ne(0)):
                f.add(s.spin, -T["oversteer"] * latFinal / grip)
                with f.if_(s.spin > T["maxSpin"]):
                    f.set(s.spin, T["maxSpin"])
                with f.if_(s.spin < -T["maxSpin"]):
                    f.set(s.spin, -T["maxSpin"])
            tip = f.var("tip", J / grip - T["rollStart"])
            with f.if_(tip > 0):
                tq = f.var("tq", tip * T["rollGain"])
                tt = f.var("tt", car.m_TerrainType)
                cond = tt.eq(SLIDE_TERRAINS[0])
                for t in SLIDE_TERRAINS[1:]:
                    cond = cond.or_(tt.eq(t))
                with f.if_(cond):
                    f.set(tq, tq * T["terrainTrip"])
                with f.if_(latOld > 0):
                    f.add(s.rollVel, tq)
                with f.else_():
                    f.add(s.rollVel, -tq)
            f.add(s.fx, 1)
            with f.if_(s.fx >= 3):
                f.set(s.fx, 0)
                f.do(Self.slideFx(car))
        with f.else_():
            f.set(s.sliding, False)
    f.set(s.J, J)
    f.set(s.grip, grip)
    # drift angle: how far the travel direction is from where the car points
    fwdV = f.var("fwdV", v.x * fx + v.z * fz)
    latV = f.var("latV", v.x * fz - v.z * fx)
    spd = f.var("spd", Math.sqrt(fwdV * fwdV + latV * latV))
    f.set(s.drift, 0)
    over_ = f.var("overAngle", 0)
    with f.if_(car.m_bFlying.not_().and_(spd > s.baseMaxVel * T["driftTipSpeed"])):
        f.set(s.drift, Math.atan2(Math.abs(latV), Math.abs(fwdV)) / DEG)
        f.set(over_, s.drift - T["driftTipAngle"])
    with f.if_(over_ > 0):
        # tip load: charges with the drift beyond the tip angle, faster the faster the
        # car goes (a slow, tightly turned launch charges it slowly); the lean torque
        # ramps in as it charges, so rollover comes after a sustained slide, not at once
        sf = f.var("sf", spd / (s.baseMaxVel * T["driftTipFull"]))
        with f.if_(sf > 1):
            f.set(sf, 1)
        f.add(s.tipLoad, over_ * sf * sf)
        k = f.var("k", s.tipLoad / T["driftTipLoad"])
        with f.if_(k > 1):
            f.set(k, 1)
        tq2 = f.var("tq2", over_ * T["driftTipGain"] * k)
        with f.if_(latV > 0):
            f.add(s.rollVel, tq2)
        with f.else_():
            f.add(s.rollVel, -tq2)
    with f.else_():
        f.set(s.tipLoad, s.tipLoad * T["driftTipDecay"])
    # overspeed rollover: well above the car's normal top speed any real steering tips it,
    # without waiting for a drift angle or tip load to build up (at several times top
    # speed the car is off the road within a few ticks). The lean torque grows with how
    # far over the cap the speed is and with the steering lock; slightly over the cap
    # it stays below what the springs hold up.
    ovr = f.var("ovr", spd / capUse - T["overspeedStart"])
    st = f.var("st", Math.min(1, Math.abs(car.m_Handle) / car.m_MaxHandle))
    with f.if_(car.m_bFlying.not_().and_(ovr > 0)):
        tq3 = f.var("tq3", ovr * st * T["overspeedTip"])
        with f.if_(latOld > 0):
            f.add(s.rollVel, tq3)
        with f.else_():
            f.add(s.rollVel, -tq3)
    # yaw spin from bumps fades out (slower while sliding)
    with f.if_(s.spin.ne(0)):
        with f.if_(s.sliding):
            f.set(s.spin, s.spin * T["spinDecaySlide"])
        with f.else_():
            f.set(s.spin, s.spin * T["spinDecayGrip"])
        with f.if_(Math.abs(s.spin) < 0.2):
            f.set(s.spin, 0)
    # body roll while the wheels are (mostly) down
    with f.if_(s.roll.ne(0).or_(s.rollVel.ne(0))):
        with f.if_(Math.abs(s.roll) < T["tipAngle"]):
            f.set(s.rollVel, (s.rollVel - s.roll * T["rollSpring"]) * T["rollDamp"])
        with f.else_():
            with f.if_(s.roll > 0):
                f.add(s.rollVel, T["fallAccel"])
            with f.else_():
                f.add(s.rollVel, -T["fallAccel"])
        f.add(s.roll, s.rollVel)
        with f.if_(Math.abs(s.roll) >= 90):
            f.set(s.over, 1)
            f.set(s.rest, 0)
        with f.else_():
            with f.if_((Math.abs(s.roll) < 0.5).and_(Math.abs(s.rollVel) < 0.5)):
                f.set(s.roll, 0)
                f.set(s.rollVel, 0)

    # ---- overturned(car, s, lat): tumbling, lying on side/roof, righting --------------------------
    f = C.static_method("overturned", ["car", "s", "lat"])
    car, s, lat = f.params
    v = f.var("v", car.currState.vel)
    k = f.var("k", T["overFriction"])
    with f.if_(s.over.eq(2)):
        f.set(k, 0.5)
    f.set(v.x, s.pvx * k)                    # ignore the tyres: the car slides on its body
    f.set(v.z, s.pvz * k)
    f.set(lat, lat * k)
    f.set(s.sliding, False)
    f.set(s.J, 0)
    f.set(s.lat, lat)
    f.set(s.spin, s.spin * 0.7)
    with f.if_(Math.abs(s.spin) < 0.2):
        f.set(s.spin, 0)
    with f.if_(s.over.eq(2)):                # righting itself
        step = f.var("step", T["recoverStep"])
        with f.if_(Math.abs(s.roll) <= step):
            f.do(Self.reset(s))
        with f.else_():
            with f.if_(s.roll > 0):
                f.add(s.roll, -step)
            with f.else_():
                f.add(s.roll, step)
        f.ret()
    with f.if_(Math.abs(lat) > s.baseMaxVel * T["settleSpeed"]):
        w = f.var("w", Math.abs(lat) / s.hw * 57.29577951308232 * T["tumbleRate"])
        with f.if_(w > T["maxTumble"]):
            f.set(w, T["maxTumble"])
        with f.if_(lat < 0):
            f.set(w, -w)
        f.set(s.rollVel, w)
        f.set(s.rest, 0)
    with f.else_():
        target = f.var("target", Math.round(s.roll / 90) * 90)
        f.set(s.rollVel, (target - s.roll) * 0.5)
        with f.if_(Math.abs(target - s.roll) < 2):
            f.set(s.roll, target)
            f.set(s.rollVel, 0)
            with f.if_(target.eq(0)):         # landed on its wheels: drive on
                f.set(s.over, 0)
            with f.else_():
                f.add(s.rest, 1)
                with f.if_(s.rest >= T["restTicks"]):
                    f.set(s.over, 2)
    f.add(s.roll, s.rollVel)
    with f.if_(s.roll > 180):
        f.add(s.roll, -360)
    with f.if_(s.roll <= -180):
        f.add(s.roll, 360)

    # ---- dust + tyre squeal while sliding -----------------------------------------------------------
    f = C.static_method("slideFx", ["car"])
    car, = f.params
    e = f.var("e", New(Lex("Effect::REffectData"),
                       [Lex("Const::RSpecialEffectType").DUST_BLOW_EFFECT, car.currState, None]))
    f.set(e.m_car, car)
    f.do(GameCommon.GameClient.m_SpecialEffect.EffectProcess(e))
    with f.if_(car.m_ObjType.eq(RObjectType.PLAYERCAR).and_(GameCommon.m_SoundOnOff)):
        f.do(Lex("player::RSoundMgr").GetSound("brake").play(0, 0, New(Lex("flash.media::SoundTransform"), [0.5])))

    # ---- car-car bumps -----------------------------------------------------------------------------------
    f = C.static_method("postCollision", ["car", "other"])
    car, other = f.params
    with f.if_(T["enabled"].not_().or_(is_(other, Lex("player::RCar")).not_())):
        f.ret()
    s = f.var("s", Self.stateOf(car))
    dx = f.var("dx", car.currState.loc.x - other.currState.loc.x)
    dz = f.var("dz", car.currState.loc.z - other.currState.loc.z)
    dist = f.var("dist", Math.sqrt(dx * dx + dz * dz))
    with f.if_((dist > 0.001).not_()):
        f.ret()
    nx = f.var("nx", dx / dist)
    nz = f.var("nz", dz / dist)
    ov = f.var("ov", other.preState.vel)
    sv = f.var("sv", car.preState.vel)
    # how fast the other car was closing in, relative to this car's top speed
    cr = f.var("cr", ((ov.x - sv.x) * nx + (ov.z - sv.z) * nz) / s.baseMaxVel)
    with f.if_(cr < T["bumpSlideMin"]):
        f.set(s.bumpGrip, True)
        f.ret()
    f.set(s.bumpGrip, False)
    d = f.var("d", car.m_Direction)
    fx = f.var("fx", d.x)
    fz = f.var("fz", d.z)
    n = f.var("n", Math.sqrt(fx * fx + fz * fz))
    with f.if_((n > 0.000001).not_()):
        f.ret()
    f.set(fx, fx / n)
    f.set(fz, fz / n)
    side = f.var("side", nx * fz - nz * fx)            # push direction . right
    front = f.var("front", -(dx * fx + dz * fz) / dist)  # >0: hit in the front half
    f.add(s.spin, T["bumpSpin"] * cr * front * side)
    with f.if_(s.spin > T["maxSpin"]):
        f.set(s.spin, T["maxSpin"])
    with f.if_(s.spin < -T["maxSpin"]):
        f.set(s.spin, -T["maxSpin"])
    hard = f.var("hard", cr - T["bumpRollMin"])
    with f.if_(hard > 0):
        kick = f.var("kick", T["bumpRoll"] * hard * Math.abs(side))
        with f.if_(side > 0):
            f.add(s.rollVel, kick)
        with f.else_():
            f.add(s.rollVel, -kick)

    # ---- render: extra roll + lift so the body pivots on its edge -------------------------------------
    f = C.static_method("rollFor", ["car", "roll"], returns=True, fallback=None)
    car, roll = f.params
    f.fallback = roll
    s = f.var("s", car.chaosPhys)
    with f.if_(T["enabled"].and_(s.ne(None)).and_(s.roll.ne(0))):
        f.ret(roll + s.roll * T["rollSign"])
    f.ret(roll)

    # The body rotates around its origin (bottom centre), so lift it until its lowest
    # corner touches the ground again. SetRenderObjectLoc copies loc into the render
    # object (and wheels), so loc.y is raised just for that call.
    f = C.static_method("preLoc", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.eq(None)):
        f.ret()
    f.set(s.locAdj, 0)
    f.set(s.renderLift, 0)
    # custom body (applyBody): SetRenderObjectLoc places the wheels from WheelOffset[style]
    # (shared by every car of that style), so only for this call point it at this car's own
    with f.if_(s.busWheels.ne(None).and_(s.woSwapped.ne(True))):
        wo = f.var("wo", Lex("Const::RPlayerType").WheelOffset)
        f.set(s.savedWO, wo[car.m_CarStyle])
        f.set(wo[car.m_CarStyle], s.busWheels)
        f.set(s.woSwapped, True)
    with f.if_(T["enabled"].not_().or_(s.roll.eq(0))):
        f.ret()
    a = f.var("a", s.roll * DEG)
    c = f.var("c", Math.cos(a))
    low = f.var("low", s.minY * c)
    with f.if_(c < 0):
        f.set(low, s.maxY * c)
    f.set(low, low - s.hw * Math.abs(Math.sin(a)))
    lift = f.var("lift", s.minY - low)
    with f.if_(lift > 0):
        f.set(s.locAdj, lift)
        f.set(s.renderLift, lift)
        f.add(car.currState.loc.y, lift)

    f = C.static_method("postLoc", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.woSwapped.eq(True))):
        f.set(Lex("Const::RPlayerType").WheelOffset[car.m_CarStyle], s.savedWO)
        f.set(s.woSwapped, False)
    with f.if_(s.ne(None).and_(s.locAdj.ne(0))):
        f.add(car.currState.loc.y, -s.locAdj)
        f.set(s.locAdj, 0)

    # The chase camera aims at m_renderObject.y + 150; aim at the un-lifted car so
    # the view doesn't tilt up and lose the car while it is on its side / roof.
    f = C.static_method("postAddOil", ["client"])
    f.add(Self.oilPickups, 1)

    # ---- moving props / traffic cars in step with the game ----------------------------------------------
    # The game moves the player and the chase camera once per tick (12 a second) but redraws every frame (20 fps), so
    # a mesh that the page moves a little every browser frame glides while everything else steps: it looks laggy. Meshes
    # given a velocity with setVel(group, n, vx, vz) (group 0 = traffic, 1 = props; units/s) are moved here instead,
    # right before the frame is drawn, by the game time that has passed since the last frame
    # (RGameClient.preticktime grows by 83 per tick), not at all while the game is paused. The page reads the
    # position back with property reads and only writes it to teleport a mesh.
    f = C.static_method("setVel", ["group", "n", "vx", "vz"], returns=True, fallback=False)
    group, n, vx, vz = f.params
    with f.if_(group.eq(0)):
        with f.if_(Self.trafficVel.eq(None)):
            f.set(Self.trafficVel, New(Lex("Array")))
        f.set(Self.trafficVel[n * 2], vx)
        f.set(Self.trafficVel[n * 2 + 1], vz)
    with f.else_():
        with f.if_(Self.propVel.eq(None)):
            f.set(Self.propVel, New(Lex("Array")))
        f.set(Self.propVel[n * 2], vx)
        f.set(Self.propVel[n * 2 + 1], vz)
    f.ret(True)

    f = C.static_method("stepKin", ["client"])
    client, = f.params
    pt = f.var("pt", client.preticktime)
    last = f.var("last", Self.kinTick)
    f.set(Self.kinTick, pt)
    with f.if_(last.eq(None).or_(client.pause.eq(True))):
        f.ret()
    ticks = f.var("ticks", (pt - last) / 83)
    with f.if_(ticks > 6):
        f.set(ticks, 6)
    with f.if_(ticks > 0):
        dt = f.var("dt", ticks / 12)
        m = f.var("m", None)
        vx = f.var("vx", 0)
        vz = f.var("vz", 0)
        i = f.var("i", 0)
        for meshes, vels in ((Self.traffic, Self.trafficVel), (Self.props, Self.propVel)):
            f.set(i, 0)
            with f.if_(meshes.ne(None).and_(vels.ne(None))):
                with f.while_(i < meshes.length):
                    f.set(m, meshes[i])
                    f.set(vx, vels[i * 2])
                    f.set(vz, vels[i * 2 + 1])
                    # (a velocity that was never set is undefined: NaN > 0 is false, so it is skipped)
                    with f.if_(m.ne(None).and_(vx * vx + vz * vz > 0)):
                        f.add(m.x, vx * dt)
                        f.add(m.z, vz * dt)
                    f.add(i, 1)

    # ---- smooth motion: render interpolation ---------------------------------------------------------------
    # RGameClient.Loop runs RefreshGame (one 12 Hz tick: input, every car's Tick, collisions) as often as the clock asks, then moves
    # the camera, sets LOD / visibility and draws. A car's meshes are only placed in its Tick (SetCarPose), so at 20 frames a second
    # each pose is drawn for one or two frames: the motion judders. Instead, after every tick the poses are recorded (postRefresh),
    # and each frame (smoothFrame, before the camera) the car's body and wheels are put between the last two poses, by how far the
    # clock is into the next tick; the camera follows that spot (its chase code reads currState.loc, so that is swapped for the frame
    # too, smoothCamBack puts it back). Props and traffic cars with a velocity (stepKin) are drawn as far back, so everything shows
    # the same moment: one tick behind the physics. After drawing (postLoop) the true poses are put back, so ticks, collisions and
    # the page only ever see the real ones.
    BODY = ["n11", "n12", "n13", "n14", "n21", "n22", "n23", "n24", "n31", "n32", "n33", "n34"]
    POS = ["n14", "n24", "n34"]
    WHEELS = ["m_FLWheelObject", "m_FRWheelObject", "m_BLWheelObject", "m_BRWheelObject"]
    LOC0 = len(BODY) + 3 * len(WHEELS)        # [LOC0 .. LOC0 + 2] = currState.loc; [LOC0 + 3] (ipTrue only) = preState.loc.y
    NV = LOC0 + 3

    f = C.static_method("postRefresh", ["client"])
    client, = f.params
    cars = f.var("cars", client.m_CarList)
    with f.if_(cars.eq(None)):
        f.ret()
    i = f.var("i", 0)
    car = f.var("car", None)
    st = f.var("st", None)
    cur = f.var("cur", None)
    prev = f.var("prev", None)
    o = f.var("o", None)
    with f.while_(i < cars.length):
        f.set(car, cars[i])
        with f.if_(car.ne(None).and_(car.m_renderObject.ne(None))):
            f.set(st, Self.stateOf(car))
            with f.if_(st.ipCur.eq(None)):
                f.set(st.ipCur, New(Lex("Array")))
                f.set(st.ipPrev, New(Lex("Array")))
                f.set(st.ipTrue, New(Lex("Array")))
                f.set(st.ipN, 0)
            f.set(cur, st.ipCur)
            f.set(prev, st.ipPrev)
            f.set(st.ipYpp, prev[LOC0 + 1])
            for k in range(NV):
                f.set(prev[k], cur[k])
            f.set(o, car.m_renderObject.transform)
            for k, n in enumerate(BODY):
                f.set(cur[k], getattr(o, n))
            for w, name in enumerate(WHEELS):
                f.set(o, getattr(car, name))
                with f.if_(o.ne(None)):
                    for k, n in enumerate(POS):
                        f.set(cur[len(BODY) + w * 3 + k], getattr(o.transform, n))
            f.set(cur[LOC0], car.currState.loc.x)
            f.set(cur[LOC0 + 1], car.currState.loc.y)
            f.set(cur[LOC0 + 2], car.currState.loc.z)
            f.add(st.ipN, 1)
        f.add(i, 1)

    f = C.static_method("smoothFrame", ["client"])
    client, = f.params
    with f.if_(T["smooth"].not_()):
        f.ret()
    tpf = f.var("tpf", client.TIMEPERFRAME)
    with f.if_((tpf > 0).not_()):
        f.set(tpf, 83)
    a = f.var("a", (GCall("flash.utils::getTimer") - client.preticktime) / tpf)
    with f.if_(a > 1):
        f.set(a, 1)
    with f.if_((a > 0).not_()):
        f.set(a, 0)
    with f.if_(client.pause.eq(True)):
        f.set(a, 1)
    cars = f.var("cars", client.m_CarList)
    i = f.var("i", 0)
    car = f.var("car", None)
    st = f.var("st", None)
    cur = f.var("cur", None)
    prev = f.var("prev", None)
    tr = f.var("tr", None)
    o = f.var("o", None)
    dx = f.var("dx", 0)
    dz = f.var("dz", 0)
    with f.while_(cars.ne(None).and_(i < cars.length)):
        f.set(car, cars[i])
        f.set(st, None)
        with f.if_(car.ne(None)):
            f.set(st, car.chaosPhys)
        with f.if_(st.ne(None).and_(st.ipN >= 2).and_(car.m_renderObject.ne(None))):
            f.set(cur, st.ipCur)
            f.set(prev, st.ipPrev)
            f.set(tr, st.ipTrue)
            f.set(dx, cur[LOC0] - prev[LOC0])
            f.set(dz, cur[LOC0 + 2] - prev[LOC0 + 2])
            with f.if_(dx * dx + dz * dz < T["smoothSnap"] * T["smoothSnap"]):
                f.set(o, car.m_renderObject.transform)
                for k, n in enumerate(BODY):
                    f.set(tr[k], getattr(o, n))
                    f.set(getattr(o, n), prev[k] + (cur[k] - prev[k]) * a)
                for w, name in enumerate(WHEELS):
                    f.set(o, getattr(car, name))
                    with f.if_(o.ne(None)):
                        for k, n in enumerate(POS):
                            j = len(BODY) + w * 3 + k
                            f.set(tr[j], getattr(o.transform, n))
                            f.set(getattr(o.transform, n), prev[j] + (cur[j] - prev[j]) * a)
                f.set(st.ipShown, True)
                # the player's car: the chase camera works from currState.loc (and preState.loc.y, the tick before)
                with f.if_(i.eq(client.m_PlayerID)):
                    for k, c in enumerate("xyz"):
                        f.set(tr[LOC0 + k], getattr(car.currState.loc, c))
                        f.set(getattr(car.currState.loc, c), prev[LOC0 + k] + (cur[LOC0 + k] - prev[LOC0 + k]) * a)
                    f.set(tr[LOC0 + 3], car.preState.loc.y)
                    with f.if_(st.ipN >= 3):
                        f.set(car.preState.loc.y, st.ipYpp + (prev[LOC0 + 1] - st.ipYpp) * a)
                    f.set(st.ipLoc, True)
        f.add(i, 1)
    # props and traffic cars moving by themselves (stepKin has them where they are at the last tick): drawn (1 - a) ticks back
    back = f.var("back", (1 - a) * tpf / 1000)
    pt = f.var("pt", Self.propTrue)
    with f.if_(pt.eq(None)):
        f.set(pt, New(Lex("Array")))
        f.set(Self.propTrue, pt)
    m = f.var("m", None)
    vx = f.var("vx", 0)
    vz = f.var("vz", 0)
    for meshes, vels in ((Self.traffic, Self.trafficVel), (Self.props, Self.propVel)):
        f.set(i, 0)
        with f.if_(meshes.ne(None).and_(vels.ne(None))):
            with f.while_(i < meshes.length):
                f.set(m, meshes[i])
                f.set(vx, vels[i * 2])
                f.set(vz, vels[i * 2 + 1])
                with f.if_(m.ne(None).and_(vx * vx + vz * vz > 0)):
                    f.do(pt.push(m, m.x, m.z))
                    f.add(m.x, -vx * back)
                    f.add(m.z, -vz * back)
                f.add(i, 1)

    # end of the camera code: the player's currState.loc / preState.loc.y back to the real ones
    f = C.static_method("smoothCamBack", ["client"])
    client, = f.params
    car = f.var("car", client.m_CarList[client.m_PlayerID])
    with f.if_(car.eq(None)):
        f.ret()
    st = f.var("st", car.chaosPhys)
    with f.if_(st.ne(None).and_(st.ipLoc.eq(True))):
        tr = f.var("tr", st.ipTrue)
        for k, c in enumerate("xyz"):
            f.set(getattr(car.currState.loc, c), tr[LOC0 + k])
        f.set(car.preState.loc.y, tr[LOC0 + 3])
        f.set(st.ipLoc, False)

    # frameRate: only while racing (RENDER_PLAYING = 2) and not paused. The menus, the countdown's camera fly-in, the result screens,
    # the pop-ups that pause the game (game over, quit), a reset's fade and the policewoman's slide in / out are timeline / per-frame
    # animations made for the SWF's own rate, which is put back for them (this Ruffle has no MovieClip.isPlaying to slow them one by one).
    f = C.static_method("preLoop", ["client"])
    client, = f.params
    f.set(Self.loopT0, GCall("flash.utils::getTimer"))
    stage = f.var("stage", client.stage)
    with f.if_(stage.ne(None)):
        with f.if_(Self.baseFrameRate.eq(None)):
            f.set(Self.baseFrameRate, stage.frameRate)
        want = f.var("want", Self.baseFrameRate)
        # (a paused game keeps the high rate during NOS Nitro's dolly zoom, which is drawn by the camera hook)
        with f.if_((T["frameRate"] > 0).and_(client.m_RenderMode.eq(2))
                   .and_(client.pause.ne(True).or_(T["camDolly"] > 0).or_(T["camFov"].ne(1)).or_(T["camFree"].eq(True)))):
            f.set(want, T["frameRate"])
            # timeline animations that play during the race, kept at their own speed: the dark-screen fade of a reset (m_scMask,
            # while the player's car isCarOut and until the fade is back at frame 1: a reset takes as long as it always did) and the policewoman pop-up's slide in / out
            # (frames 2-4 and 10+; 5-9 are the messages it holds, 1 is hidden)
            pc = f.var("pc", client.m_CarList[client.m_PlayerID])
            with f.if_(pc.ne(None).and_(pc.isCarOut.eq(True)).or_(client.m_scMask.currentFrame > 1)):
                f.set(want, Self.baseFrameRate)
            gf = f.var("gf", client.mc_GuideWnd.currentFrame)
            with f.if_((gf > 1).and_((gf < 5).or_(gf > 9))):
                f.set(want, Self.baseFrameRate)
        with f.if_(stage.frameRate.ne(want)):
            f.set(stage.frameRate, want)

    # Per-frame game code made for 20 frames a second (see HOOKS "GATE"): true at most 20 times a second per object, keeping step
    # with the clock (a late call catches up, a long gap starts over). Always true at 20 frames a second or less.
    f = C.static_method("gate20", ["o"], returns=True, fallback=True)
    o, = f.params
    with f.if_((T["frameRate"] > 20).not_()):
        f.ret(True)
    d = f.var("d", Self.gateTimes)
    with f.if_(d.eq(None)):
        f.set(d, New(Lex("flash.utils::Dictionary"), [True]))
        f.set(Self.gateTimes, d)
    t = f.var("t", GCall("flash.utils::getTimer"))
    last = f.var("last", d[o])
    with f.if_(last.eq(None)):
        f.set(d[o], t)
        f.ret(True)
    with f.if_(t - last >= 47):
        with f.if_(t - last > 250):
            f.set(d[o], t)
        with f.else_():
            f.set(d[o], last + 50)
        f.ret(True)
    f.ret(False)

    # after drawing: everything back where the physics has it
    f = C.static_method("postLoop", ["client"])
    client, = f.params
    f.set(Self.frameMs, Self.frameMs * 0.9 + (GCall("flash.utils::getTimer") - Self.loopT0) * 0.1)
    f.add(Self.frames, 1)
    f.do(Self.smoothCamBack(client))
    cars = f.var("cars", client.m_CarList)
    i = f.var("i", 0)
    car = f.var("car", None)
    st = f.var("st", None)
    tr = f.var("tr", None)
    o = f.var("o", None)
    with f.while_(cars.ne(None).and_(i < cars.length)):
        f.set(car, cars[i])
        f.set(st, None)
        with f.if_(car.ne(None)):
            f.set(st, car.chaosPhys)
        with f.if_(st.ne(None).and_(st.ipShown.eq(True))):
            f.set(tr, st.ipTrue)
            f.set(o, car.m_renderObject.transform)
            for k, n in enumerate(BODY):
                f.set(getattr(o, n), tr[k])
            for w, name in enumerate(WHEELS):
                f.set(o, getattr(car, name))
                with f.if_(o.ne(None)):
                    for k, n in enumerate(POS):
                        f.set(getattr(o.transform, n), tr[len(BODY) + w * 3 + k])
            f.set(st.ipShown, False)
        f.add(i, 1)
    pt = f.var("pt", Self.propTrue)
    with f.if_(pt.ne(None)):
        j = f.var("j", 0)
        m = f.var("m", None)
        with f.while_(j < pt.length):
            f.set(m, pt[j])
            f.set(m.x, pt[j + 1])
            f.set(m.z, pt[j + 2])
            f.add(j, 3)
        f.set(pt.length, 0)

    f = C.static_method("preCamera", ["client"])
    client, = f.params
    f.do(Self.stepKin(client))
    f.do(Self.smoothFrame(client))
    car = f.var("car", client.m_CarList[client.m_PlayerID])
    with f.if_(car.eq(None)):
        f.ret()
    s = f.var("s", car.chaosPhys)
    # the dolly of last frame comes off before the game's camera code runs (postCamera puts this frame's on)
    with f.if_(s.ne(None).and_(s.pullOn.eq(True))):
        pcam = f.var("pcam", client.m_View.camera)
        f.add(pcam.x, -s.pullX)
        f.add(pcam.y, -s.pullY)
        f.add(pcam.z, -s.pullZ)
        f.set(s.pullOn, False)
    with f.if_(s.ne(None).and_(s.renderLift > 0)):
        f.set(s.camAdj, s.renderLift)
        f.add(car.m_renderObject.y, -s.camAdj)

    # First person and the Griefer trollface wreck: the player's own car is hidden (its meshes, not scaled down: the game's physics reads
    # the render object's transform, so a shrunk one slows the car, and writing a scale makes PV3D rebuild the orientation from
    # Euler angles, which can turn the car 180 degrees against its pose: m_Direction then points backwards and the steering
    # is inverted). LODLoop is what shows them, so this runs right after it.
    f = C.static_method("postLOD", ["client"])
    client, = f.params
    with f.if_(T["fpv"].or_(T["hideCar"])):
        car = f.var("car", client.m_CarList[client.m_PlayerID])
        with f.if_(car.ne(None)):
            for name in ("m_renderObject", "m_lowRndrObject", "m_middleRndrObject", "m_highRndrObject",
                         "m_FLWheelObject", "m_FRWheelObject", "m_BLWheelObject", "m_BRWheelObject"):
                f.set(getattr(car, name).visible, False)

    f = C.static_method("postCamera", ["client"])
    client, = f.params
    car = f.var("car", client.m_CarList[client.m_PlayerID])
    with f.if_(car.eq(None)):
        f.ret()
    s = f.var("s", car.chaosPhys)
    with f.if_(s.ne(None).and_(s.camAdj.ne(0))):
        f.add(car.m_renderObject.y, s.camAdj)
        f.set(s.camAdj, 0)
    # a big custom body (see applyBody) pulls the chase camera back and up, then re-aims it
    with f.if_(s.ne(None).and_(s.bodyOn.eq(True)).and_(T["enabled"])):
        cam = f.var("cam", client.m_View.camera)
        d = f.var("d", car.m_Direction)
        n = f.var("n", Math.sqrt(d.x * d.x + d.z * d.z))
        cx = f.var("cx", cam.x - car.currState.loc.x)
        cz = f.var("cz", cam.z - car.currState.loc.z)
        with f.if_((n > 0.000001).and_(Math.sqrt(cx * cx + cz * cz) < 350)):
            f.add(cam.x, -d.x / n * s.camBack)
            f.add(cam.z, -d.z / n * s.camBack)
            f.add(cam.y, s.camUp)
            lift = f.var("lift", 150 - s.renderLift)
            f.add(car.m_renderObject.y, lift)
            f.do(cam.lookAt(car.m_renderObject))
            f.add(car.m_renderObject.y, -lift)
    # first person: camera in the driver's seat, looking where the nose points (the render object's forward axis, which has
    # the slope's pitch). lookAt wants an object to look at, so the car's mesh is moved out ahead for the call and put back.
    with f.if_(T["fpv"]):
        ro = f.var("ro", car.m_renderObject)
        cam = f.var("cam", client.m_View.camera)
        d = f.var("d", car.m_Direction)
        n = f.var("n", Math.sqrt(d.x * d.x + d.z * d.z))
        with f.if_(n > 0.000001):
            ox = f.var("ox", ro.x)
            oy = f.var("oy", ro.y)
            oz = f.var("oz", ro.z)
            f.set(cam.x, car.currState.loc.x + d.x / n * T["fpvAhead"])
            f.set(cam.y, car.currState.loc.y + T["fpvUp"])
            f.set(cam.z, car.currState.loc.z + d.z / n * T["fpvAhead"])
            # (the transform carries the mesh's scale, which the page shrinks to hide the car: normalise the axis)
            fl = f.var("fl", Math.sqrt(ro.transform.n13 * ro.transform.n13 + ro.transform.n23 * ro.transform.n23
                                       + ro.transform.n33 * ro.transform.n33))
            with f.if_(fl > 0.0000000001):
                f.set(ro.x, cam.x + ro.transform.n13 / fl * 1000)
                f.set(ro.y, cam.y + (ro.transform.n23 / fl - T["fpvPitch"]) * 1000)
                f.set(ro.z, cam.z + ro.transform.n33 / fl * 1000)
            with f.else_():
                f.set(ro.x, cam.x + d.x / n * 1000)
                f.set(ro.y, cam.y - T["fpvPitch"] * 1000)
                f.set(ro.z, cam.z + d.z / n * 1000)
            f.do(cam.lookAt(ro))
            f.set(ro.x, ox)
            f.set(ro.y, oy)
            f.set(ro.z, oz)

    # Free camera (the drone effect): put where the page says, looking at the point the page says. lookAt wants an object to look at, so the
    # car's mesh is moved there for the call and put back (as in first person).
    with f.if_(T["camFree"].eq(True)):
        fro = f.var("fro", car.m_renderObject)
        fcam = f.var("fcam", client.m_View.camera)
        fox = f.var("fox", fro.x)
        foy = f.var("foy", fro.y)
        foz = f.var("foz", fro.z)
        f.set(fcam.x, T["camPX"])
        f.set(fcam.y, T["camPY"])
        f.set(fcam.z, T["camPZ"])
        f.set(fro.x, T["camLX"])
        f.set(fro.y, T["camLY"])
        f.set(fro.z, T["camLZ"])
        f.do(fcam.lookAt(fro))
        f.set(fro.x, fox)
        f.set(fro.y, foy)
        f.set(fro.z, foz)

    # NOS Nitro's dolly zoom. Camera: moved camDolly of the way along its line of sight towards the point the chase camera looks at
    # (150 above the car's mesh), so it still looks at it; remembered (s.pull*) so preCamera can take exactly that off again.
    zcam = f.var("zcam", client.m_View.camera)
    with f.if_(s.ne(None).and_(T["fpv"].not_()).and_(T["camDolly"] > 0)):
        zro = f.var("zro", car.m_renderObject)
        f.set(s.pullX, (zro.x - zcam.x) * T["camDolly"])
        f.set(s.pullY, (zro.y + 150 - zcam.y) * T["camDolly"])
        f.set(s.pullZ, (zro.z - zcam.z) * T["camDolly"])
        f.add(zcam.x, s.pullX)
        f.add(zcam.y, s.pullY)
        f.add(zcam.z, s.pullZ)
        f.set(s.pullOn, True)
    # Lens: the projection matrix is scaled by the change of camFov since the last frame (x and y only: depth sorting is unchanged)
    zproj = f.var("zproj", zcam.projectionUV)
    with f.if_(zproj.ne(None)):
        zwant = f.var("zwant", T["camFov"])
        with f.if_((zwant > 0.05).not_()):
            f.set(zwant, 1)
        zap = f.var("zap", Self.fovApplied)
        with f.if_(Self.fovProj.ne(zproj)):
            f.set(zap, 1)
        with f.if_(zwant.ne(zap)):
            f.do(zproj.projmat.appendScale(zwant / zap, zwant / zap, 1))
            f.set(Self.fovApplied, zwant)
            f.set(Self.fovProj, zproj)

    f.do(Self.smoothCamBack(client))

    # ---- custom body: swap the player's mesh (double-decker bus) ---------------------------------------
    # applyBody(car, verts, tris, palette, wheels)
    #   verts   flat [x, y, z, ...]
    #   tris    flat [a, b, c, colour index, ...]  (vertex indices into verts / 3)
    #   palette [0xRRGGBB, ...]  one flat colour per index; becomes a tiny texture, each face's
    #           UVs sit in the middle of its swatch (the game's meshes are textured, not coloured)
    #   wheels  [fx, fy, fz, bx, by, bz, wheelScale, camBack, camUp]  front/back wheel offset (x, y, z),
    #           WheelOffset's third element (keep 1: writing a wheel mesh's `scale` rebuilds its
    #           transform from stale Euler angles and leaves the wheels crooked until the next
    #           pose update), and how far the chase camera is pulled back / raised
    # The original geometry is kept, restoreBody() puts it back. The game copies the LOD meshes
    # into m_renderObject whenever the level of detail changes, so both are replaced.
    V3 = "org.papervision3d.core.geom.renderables::Vertex3D"
    f = C.static_method("restoreBody", ["car"])
    car, = f.params
    s = f.var("s", car.chaosPhys)
    with f.if_(s.eq(None).or_(s.bodyOn.ne(True))):
        f.ret()
    f.set(car.m_renderObject.geometry.vertices, s.origV)
    f.set(car.m_renderObject.geometry.faces, s.origF)
    f.set(car.m_highRndrObject.geometry.vertices, s.origHV)
    f.set(car.m_highRndrObject.geometry.faces, s.origHF)
    f.set(s.minY, s.origMinY)
    f.set(s.maxY, s.origMaxY)
    f.set(s.hw, s.origHw)
    f.set(s.busWheels, None)
    f.set(s.camBack, 0)
    f.set(s.camUp, 0)
    f.set(s.origV, None)
    f.set(s.origF, None)
    f.set(s.origHV, None)
    f.set(s.origHF, None)
    f.set(s.bodyOn, False)

    f = C.static_method("applyBody", ["car", "verts", "tris", "pal", "wheels"], returns=True, fallback=False)
    car, verts, tris, pal, wheels = f.params
    s = f.var("s", Self.stateOf(car))
    with f.if_(s.bodyOn.eq(True)):
        f.do(Self.restoreBody(car))
    ro = f.var("ro", car.m_renderObject)
    hi = f.var("hi", car.m_highRndrObject)
    f.set(s.origV, ro.geometry.vertices)
    f.set(s.origF, ro.geometry.faces)
    f.set(s.origHV, hi.geometry.vertices)
    f.set(s.origHF, hi.geometry.faces)
    f.set(s.origMinY, s.minY)
    f.set(s.origMaxY, s.maxY)
    f.set(s.origHw, s.hw)
    n = f.var("n", pal.length * 8)
    bd = f.var("bd", New(Lex("flash.display::BitmapData"), [n, 8, False, 0]))
    i = f.var("i", 0)
    with f.while_(i < pal.length):
        f.do(bd.fillRect(New(Lex("flash.geom::Rectangle"), [i * 8, 0, 8, 8]), pal[i]))
        f.add(i, 1)
    mat = f.var("mat", New(Lex("org.papervision3d.materials::BitmapMaterial"), [bd]))
    vs = f.var("vs", New(Lex("Array")))
    minY = f.var("minY", 100000)
    maxY = f.var("maxY", -100000)
    hw = f.var("hw", 0)
    f.set(i, 0)
    with f.while_(i < verts.length):
        f.do(vs.push(New(Lex(V3), [verts[i], verts[i + 1], verts[i + 2]])))
        with f.if_(verts[i + 1] < minY):
            f.set(minY, verts[i + 1])
        with f.if_(verts[i + 1] > maxY):
            f.set(maxY, verts[i + 1])
        with f.if_(Math.abs(verts[i]) > hw):
            f.set(hw, Math.abs(verts[i]))
        f.add(i, 3)
    fs = f.var("fs", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < tris.length):
        # a small triangle inside the swatch: UVs that are all one point would make the
        # texture mapping matrix singular (the colours come out as garbage)
        uc = f.var("uc", (tris[i + 3] * 8 + 4) / n)
        NUV = Lex("org.papervision3d.core.math::NumberUV")
        tv = f.var("tv", New(Lex("Array")))
        f.do(tv.push(vs[tris[i]]))
        f.do(tv.push(vs[tris[i + 1]]))
        f.do(tv.push(vs[tris[i + 2]]))
        tu = f.var("tu", New(Lex("Array")))
        f.do(tu.push(New(NUV, [uc - 2 / n, 0.25])))
        f.do(tu.push(New(NUV, [uc + 2 / n, 0.25])))
        f.do(tu.push(New(NUV, [uc, 0.75])))
        f.do(fs.push(New(Lex("org.papervision3d.core.geom.renderables::Triangle3D"), [hi, tv, mat, tu])))
        f.add(i, 4)
    f.set(ro.geometry.vertices, vs)
    f.set(ro.geometry.faces, fs)
    f.set(hi.geometry.vertices, vs)
    f.set(hi.geometry.faces, fs)
    f.set(s.minY, minY)
    f.set(s.maxY, maxY)
    f.set(s.hw, hw)
    # wheel placement + size (the game rewrites the wheel locations from WheelOffset every tick)
    bw = f.var("bw", New(Lex("Array")))
    f.do(bw.push(New(Lex("flash.geom::Vector3D"), [wheels[0], wheels[1], wheels[2]])))
    f.do(bw.push(New(Lex("flash.geom::Vector3D"), [wheels[3], wheels[4], wheels[5]])))
    f.do(bw.push(wheels[6]))
    f.set(s.busWheels, bw)
    f.set(s.camBack, wheels[7])
    f.set(s.camUp, wheels[8])
    f.set(s.bodyOn, True)
    f.ret(True)

    # applyBodyTex(car, verts, uvs, tris, mi, wheels): like applyBody, but the mesh is textured with the
    # terrain material number `mi` (the map's own car atlases, as Heavy Traffic uses), or, for mi >= 1000, the
    # makeTrafficMat material mi - 1000: verts x,y,z.., uvs u,v..
    # per vertex, tris a,b,c.. (faces are built (v2,v1,v0), the terrain's order). wheels as for applyBody.
    # restoreBody() undoes it.
    f = C.static_method("applyBodyTex", ["car", "verts", "uvs", "tris", "mi", "wheels"], returns=True, fallback=False)
    car, verts, uvs, tris, mi, wheels = f.params
    s = f.var("s", Self.stateOf(car))
    gc = f.var("gc", GameCommon.GameClient)
    tm = f.var("tm", None)
    with f.if_(mi < 1000):
        f.set(tm, gc.m_Terrain.m_resMap.m_lMaterialBuf[mi])
    with f.if_(mi > 999):
        # 1000 + n: material n of makeTrafficMat (the other courses have no car atlases among their terrain materials)
        with f.if_(Self.trafficMats.eq(None)):
            f.ret(False)
        f.set(tm, Self.trafficMats[mi - 1000])
    with f.if_(tm.eq(None)):
        f.ret(False)
    with f.if_(s.bodyOn.eq(True)):
        f.do(Self.restoreBody(car))
    ro = f.var("ro", car.m_renderObject)
    hi = f.var("hi", car.m_highRndrObject)
    f.set(s.origV, ro.geometry.vertices)
    f.set(s.origF, ro.geometry.faces)
    f.set(s.origHV, hi.geometry.vertices)
    f.set(s.origHF, hi.geometry.faces)
    f.set(s.origMinY, s.minY)
    f.set(s.origMaxY, s.maxY)
    f.set(s.origHw, s.hw)
    vs = f.var("vs", New(Lex("Array")))
    nuv = f.var("nuv", New(Lex("Array")))
    minY = f.var("minY", 100000)
    maxY = f.var("maxY", -100000)
    hw = f.var("hw", 0)
    i = f.var("i", 0)
    with f.while_(i < verts.length):
        f.do(vs.push(New(Lex(V3), [verts[i], verts[i + 1], verts[i + 2]])))
        with f.if_(verts[i + 1] < minY):
            f.set(minY, verts[i + 1])
        with f.if_(verts[i + 1] > maxY):
            f.set(maxY, verts[i + 1])
        with f.if_(Math.abs(verts[i]) > hw):
            f.set(hw, Math.abs(verts[i]))
        f.add(i, 3)
    NUV = Lex("org.papervision3d.core.math::NumberUV")
    f.set(i, 0)
    with f.while_(i < uvs.length):
        f.do(nuv.push(New(NUV, [uvs[i], uvs[i + 1]])))
        f.add(i, 2)
    fs = f.var("fs", New(Lex("Array")))
    a = f.var("a", 0)
    b_ = f.var("b", 0)
    c_ = f.var("c", 0)
    tv = f.var("tv", None)
    tu = f.var("tu", None)
    f.set(i, 0)
    with f.while_(i < tris.length):
        f.set(a, tris[i])
        f.set(b_, tris[i + 1])
        f.set(c_, tris[i + 2])
        f.set(tv, New(Lex("Array")))
        f.do(tv.push(vs[c_]))
        f.do(tv.push(vs[b_]))
        f.do(tv.push(vs[a]))
        f.set(tu, New(Lex("Array")))
        f.do(tu.push(nuv[c_]))
        f.do(tu.push(nuv[b_]))
        f.do(tu.push(nuv[a]))
        f.do(fs.push(New(Lex("org.papervision3d.core.geom.renderables::Triangle3D"), [hi, tv, tm, tu])))
        f.add(i, 3)
    f.set(ro.geometry.vertices, vs)
    f.set(ro.geometry.faces, fs)
    f.set(hi.geometry.vertices, vs)
    f.set(hi.geometry.faces, fs)
    f.set(s.minY, minY)
    f.set(s.maxY, maxY)
    f.set(s.hw, hw)
    bw = f.var("bw", New(Lex("Array")))
    f.do(bw.push(New(Lex("flash.geom::Vector3D"), [wheels[0], wheels[1], wheels[2]])))
    f.do(bw.push(New(Lex("flash.geom::Vector3D"), [wheels[3], wheels[4], wheels[5]])))
    f.do(bw.push(wheels[6]))
    f.set(s.busWheels, bw)
    f.set(s.camBack, wheels[7])
    f.set(s.camUp, wheels[8])
    f.set(s.bodyOn, True)
    f.ret(True)

    f = C.static_method("applyBodyTexPlayer", ["verts", "uvs", "tris", "mi", "wheels"], returns=True, fallback=False)
    verts, uvs, tris, mi, wheels = f.params
    gc = f.var("gc", GameCommon.GameClient)
    f.ret(Self.applyBodyTex(gc.m_CarList[gc.m_PlayerID], verts, uvs, tris, mi, wheels))

    f = C.static_method("applyBodyPlayer", ["verts", "tris", "pal", "wheels"], returns=True, fallback=False)
    verts, tris, pal, wheels = f.params
    gc = f.var("gc", GameCommon.GameClient)
    f.ret(Self.applyBody(gc.m_CarList[gc.m_PlayerID], verts, tris, pal, wheels))

    f = C.static_method("restoreBodyPlayer", [], returns=True, fallback=False)
    gc = f.var("gc", GameCommon.GameClient)
    f.do(Self.restoreBody(gc.m_CarList[gc.m_PlayerID]))
    f.ret(True)

    # ---- API for effects: kick(car, sideways speed, spin deg/tick, roll deg/tick) -----------------------
    f = C.static_method("kick", ["car", "lat", "spin", "roll"], returns=True, fallback=False)
    car, lat, spin, roll = f.params
    s = f.var("s", Self.stateOf(car))
    d = f.var("d", car.m_Direction)
    fx = f.var("fx", d.x)
    fz = f.var("fz", d.z)
    n = f.var("n", Math.sqrt(fx * fx + fz * fz))
    with f.if_(n > 0.000001):
        f.add(car.currState.vel.x, lat * fz / n)
        f.add(car.currState.vel.z, -lat * fx / n)
    f.add(s.spin, spin)
    f.add(s.rollVel, roll)
    f.ret(True)

    f = C.static_method("kickPlayer", ["lat", "spin", "roll"], returns=True, fallback=False)
    lat, spin, roll = f.params
    gc = f.var("gc", GameCommon.GameClient)
    f.ret(Self.kick(gc.m_CarList[gc.m_PlayerID], lat, spin, roll))

    # ---- API for effects: spawnBarrel(dist, side) -----------------------------------------------------
    # Puts a fuel barrel (an RTreasure of type TREE3, the same thing the map's own barrels are)
    # on the track `dist` units ahead of the player, `side` units to the right of the racing
    # line. "Ahead" follows the track's waypoint path (m_Terrain.m_path), in whichever
    # direction the car is facing, so it works around bends. Returns true if a barrel was made.
    f = C.static_method("spawnBarrel", ["dist", "side"], returns=True, fallback=False)
    dist, side = f.params
    gc = f.var("gc", GameCommon.GameClient)
    car = f.var("car", gc.m_CarList[gc.m_PlayerID])
    path = f.var("path", gc.m_Terrain.m_path.m_lPath)
    n = f.var("n", path.length)
    with f.if_(n < 4):
        f.ret(False)
    loc = f.var("loc", car.currState.loc)
    # nearest waypoint
    best = f.var("best", 1e18)
    bi = f.var("bi", 0)
    i = f.var("i", 0)
    p = f.var("p", None)
    dx = f.var("dx", 0)
    dz = f.var("dz", 0)
    with f.while_(i < n):
        f.set(p, path[i])
        f.set(dx, p.x - loc.x)
        f.set(dz, p.z - loc.z)
        with f.if_(dx * dx + dz * dz < best):
            f.set(best, dx * dx + dz * dz)
            f.set(bi, i)
        f.add(i, 1)
    # which way along the path is "forward" for the car
    step = f.var("step", 1)
    j = f.var("j", bi + 1)
    with f.if_(j >= n):
        f.set(j, 1)
    d = f.var("d", car.m_Direction)
    with f.if_((path[j].x - path[bi].x) * d.x + (path[j].z - path[bi].z) * d.z < 0):
        f.set(step, -1)
    # the first waypoint to head for: the nearest one, unless it is already behind the car
    t = f.var("t", bi)
    with f.if_((path[t].x - loc.x) * d.x + (path[t].z - loc.z) * d.z < 0):
        f.set(t, bi + step)
        with f.if_(t >= n):
            f.set(t, 1)
        with f.if_(t < 0):
            f.set(t, n - 2)
    # walk `dist` units along the path from the car (waypoints are ~15000 units apart, so
    # the spot is interpolated along the segment that contains it)
    cx = f.var("cx", loc.x)
    cz = f.var("cz", loc.z)
    run = f.var("run", dist)
    cnt = f.var("cnt", 0)
    tx = f.var("tx", 0)
    tz = f.var("tz", 0)
    seg = f.var("seg", 0)
    x = f.var("x", 0)
    z = f.var("z", 0)
    done = f.var("done", False)
    with f.while_(done.not_()):
        f.set(tx, path[t].x - cx)
        f.set(tz, path[t].z - cz)
        f.set(seg, Math.sqrt(tx * tx + tz * tz))
        with f.if_((seg >= run).and_(seg > 0.001)):
            f.set(x, cx + tx / seg * run)
            f.set(z, cz + tz / seg * run)
            f.set(done, True)
        with f.else_():
            f.add(run, -seg)
            f.set(cx, path[t].x)
            f.set(cz, path[t].z)
            f.add(t, step)
            with f.if_(t >= n):
                f.set(t, 1)
            with f.if_(t < 0):
                f.set(t, n - 2)
            f.add(cnt, 1)
            with f.if_(cnt > n):
                f.ret(False)
    f.set(seg, Math.sqrt(tx * tx + tz * tz))
    # sideways offset (perpendicular to the path there; + = to the right of the direction of travel)
    f.add(x, -tz / seg * side)
    f.add(z, tx / seg * side)
    with f.if_(Self.blocked(x, z)):
        f.ret(False)
    info = f.var("info", New(Lex("common::ROBJECTINFO")))
    f.set(info.m_ObjectType, RObjectType.TREE3)
    f.set(info.m_CurrLoc, New(Lex("flash.geom::Vector3D"), [x, 0, z]))
    f.set(info.m_CurrState, Lex("Const::RObjectStateType").USEOBJECT)
    f.set(info.m_reserve, 0)
    f.do(GameCommon.AddObject(info))
    f.do(gc.CreateObject(info))
    obj = f.var("obj", gc.m_Object[gc.m_Object.length - 1])
    f.set(obj.hit, True)
    with f.if_(Self.barrels.eq(None)):
        f.set(Self.barrels, New(Lex("Array")))
    f.do(Self.barrels.push(obj))
    f.ret(True)

    # hides (and disables) every barrel spawnBarrel made that hasn't been picked up yet
    f = C.static_method("clearBarrels", [], returns=True, fallback=False)
    k = f.var("k", 0)
    with f.if_(Self.barrels.ne(None)):
        with f.while_(k < Self.barrels.length):
            f.set(Self.barrels[k].hit, False)
            f.set(Self.barrels[k].m_renderObject.visible, False)
            f.add(k, 1)
        f.set(Self.barrels, None)
    f.ret(True)

    # ---- API for effects: setOilIcon(on) (Chinese import) ---------------------------------------------
    # The HUD's fuel gauge (RGameClient.mc_InfoWnd.mc_Oil) has a picture of an oil barrel on its left: an unnamed shape (bitmap 48,
    # 65 x 68 px at x 152 in mc_InfoWnd's frame 1). With on = true it is hidden and a lightning bolt (a Sprite drawn here, "chaosBolt")
    # is put in its place, as a child of mc_Oil; with on = false the barrel is shown again and the bolt removed. Idempotent. The
    # gauge is rebuilt with the HUD (a new race, or after the info pop-up has been shown), and then the barrel is back and the bolt gone,
    # so the effect calls this again every now and then. Returns true if the HUD was there.
    f = C.static_method("setOilIcon", ["on"], returns=True, fallback=False)
    on, = f.params
    mw = f.var("mw", GameCommon.GameClient.mc_InfoWnd)
    with f.if_(mw.eq(None)):
        f.ret(False)
    oil = f.var("oil", mw.mc_Oil)
    with f.if_(oil.eq(None)):
        f.ret(False)
    k = f.var("k", 0)
    ch = f.var("ch", None)
    bx = f.var("bx", 0)
    while_n = f.var("n", mw.numChildren)
    with f.while_(k < while_n):
        f.set(ch, mw.getChildAt(k))
        f.set(bx, ch.getBounds(mw).x - 152)
        with f.if_((bx * bx < 25).and_(ch.width > 60).and_(ch.width < 70)):
            f.set(ch.visible, on.not_())
        f.add(k, 1)
    bolt = f.var("bolt", oil.getChildByName("chaosBolt"))
    with f.if_(on):
        with f.if_(bolt.eq(None)):
            f.set(bolt, New(Lex("flash.display::Sprite")))
            f.set(bolt.name, "chaosBolt")
            f.set(bolt.mouseEnabled, False)
            g = f.var("g", bolt.graphics)
            f.do(g.lineStyle(2, 0x3A2A00, 1))
            f.do(g.beginFill(0xFFD21A))
            pts = [(4, -26), (-12, 3), (-2, 3), (-6, 26), (12, -5), (2, -5), (10, -26)]
            f.do(g.moveTo(*pts[0]))
            for x, y in pts[1:] + pts[:1]:
                f.do(g.lineTo(x, y))
            f.do(g.endFill())
            f.set(bolt.filters, New(Lex("Array"), [New(Lex("flash.filters::GlowFilter"), [0xFFF176, 1, 6, 6, 2, 2])]))
            # where the barrel was, in mc_Oil's coordinates (the picture's centre is at 184.4, 19.4; mc_Oil is at 259.0, 25.6)
            f.set(bolt.scaleX, 0.62)       # drawn 52 px tall; at 0.62 it stays within the HUD strip (the barrel's glow reaches higher than its body)
            f.set(bolt.scaleY, 0.62)
            f.set(bolt.x, -74.6)
            f.set(bolt.y, -4.0)
            f.do(oil.addChild(bolt))
    with f.else_():
        with f.if_(bolt.ne(None)):
            f.do(oil.removeChild(bolt))
    f.ret(True)

    # ---- API for effects: traffic cars (Heavy Traffic)----------------------------------------------
    # makeTrafficMat(pix, w, h) turns a picture the page sends over (w*h pixels, row by row, 0xRRGGBB) into a
    # BitmapMaterial, once, and returns its number in `trafficMats` (or -1). The car atlases come from the page
    # (chaos/assets/traffic) rather than from the map's own materials: only Pyongyang's map has them.
    f = C.static_method("makeTrafficMat", ["pix", "w", "h"], returns=True, fallback=-1)
    pix, w, h = f.params
    bd = f.var("bd", New(Lex("flash.display::BitmapData"), [w, h, False, 0]))
    i = f.var("i", 0)
    with f.while_(i < pix.length):
        f.do(bd.setPixel(i % w, Math.floor(i / w), pix[i]))
        f.add(i, 1)
    with f.if_(Self.trafficMats.eq(None)):
        f.set(Self.trafficMats, New(Lex("Array")))
    f.do(Self.trafficMats.push(New(Lex("org.papervision3d.materials::BitmapMaterial"), [bd])))
    f.ret(Self.trafficMats.length - 1)

    # spawnTraffic(verts, uvs, tris, mat) builds a mesh from flat arrays (verts x,y,z.., uvs u,v..,
    # tris a,b,c.. in vertex numbers), textured with the material makeTrafficMat returned as `mat`,
    # adds it to the scene and returns its number in `traffic` (or -1). The effect then moves it with
    # plain property writes: chaosmod.CarPhysics::traffic.N.x / .y / .z / .rotationY / .visible.
    f = C.static_method("spawnTraffic", ["verts", "uvs", "tris", "mat"], returns=True, fallback=-1)
    verts, uvs, tris, mi = f.params
    gc = f.var("gc", GameCommon.GameClient)
    with f.if_(Self.trafficMats.eq(None)):
        f.ret(-1)
    tm = f.var("tm", Self.trafficMats[mi])
    with f.if_(tm.eq(None)):
        f.ret(-1)
    V3 = "org.papervision3d.core.geom.renderables::Vertex3D"
    NUV = Lex("org.papervision3d.core.math::NumberUV")
    mesh = f.var("mesh", New(Lex("org.papervision3d.core.geom::TriangleMesh3D"), [None, New(Lex("Array")), New(Lex("Array"))]))
    vs = f.var("vs", New(Lex("Array")))
    i = f.var("i", 0)
    nuv = f.var("nuv", New(Lex("Array")))
    with f.while_(i < verts.length):
        f.do(vs.push(New(Lex(V3), [verts[i], verts[i + 1], verts[i + 2]])))
        f.add(i, 3)
    f.set(i, 0)
    with f.while_(i < uvs.length):
        f.do(nuv.push(New(NUV, [uvs[i], uvs[i + 1]])))
        f.add(i, 2)
    fs = f.var("fs", New(Lex("Array")))
    a = f.var("a", 0)
    b_ = f.var("b", 0)
    c_ = f.var("c", 0)
    tv = f.var("tv", None)
    tu = f.var("tu", None)
    f.set(i, 0)
    with f.while_(i < tris.length):
        f.set(a, tris[i])
        f.set(b_, tris[i + 1])
        f.set(c_, tris[i + 2])
        # the game's terrain builds its faces as (v2, v1, v0)
        f.set(tv, New(Lex("Array")))
        f.do(tv.push(vs[c_]))
        f.do(tv.push(vs[b_]))
        f.do(tv.push(vs[a]))
        f.set(tu, New(Lex("Array")))
        f.do(tu.push(nuv[c_]))
        f.do(tu.push(nuv[b_]))
        f.do(tu.push(nuv[a]))
        f.do(fs.push(New(Lex("org.papervision3d.core.geom.renderables::Triangle3D"), [mesh, tv, tm, tu])))
        f.add(i, 3)
    f.set(mesh.geometry.vertices, vs)
    f.set(mesh.geometry.faces, fs)
    f.set(mesh.meshSort, 3)
    f.do(gc.m_View.scene.addChild(mesh))
    with f.if_(Self.traffic.eq(None)):
        f.set(Self.traffic, New(Lex("Array")))
    f.do(Self.traffic.push(mesh))
    f.ret(Self.traffic.length - 1)

    # takes one traffic car out of the scene
    f = C.static_method("dropTraffic", ["n"], returns=True, fallback=False)
    n, = f.params
    with f.if_(Self.traffic.ne(None).and_(Self.traffic[n].ne(None))):
        f.do(Lex("RockRacer").GameCommon.GameClient.m_View.scene.removeChild(Self.traffic[n]))
        f.set(Self.traffic[n], None)
        with f.if_(Self.trafficVel.ne(None)):
            f.set(Self.trafficVel[n * 2], 0)
            f.set(Self.trafficVel[n * 2 + 1], 0)
    f.ret(True)

    f = C.static_method("clearTraffic", [], returns=True, fallback=False)
    k = f.var("k", 0)
    with f.if_(Self.traffic.ne(None)):
        with f.while_(k < Self.traffic.length):
            f.do(Self.dropTraffic(k))
            f.add(k, 1)
        f.set(Self.traffic, None)
        f.set(Self.trafficVel, None)
    f.ret(True)

    # ---- API for effects: flat-coloured props (Pot Holes) -------------------------------------------
    # spawnProp(verts, tris, pal) builds a mesh from flat arrays (verts x,y,z..; tris a,b,c,colour..
    # with a,b,c vertex numbers and colour an index into pal, a list of 0xRRGGBB), adds it to the scene
    # and returns its number in `props` (or -1). Both sides of every face are drawn. The effect moves
    # it with plain property writes (chaosmod.CarPhysics::props.N.x / .y / .z / .rotationY / .visible).
    f = C.static_method("spawnProp", ["verts", "tris", "pal"], returns=True, fallback=-1)
    verts, tris, pal = f.params
    gc = f.var("gc", GameCommon.GameClient)
    n = f.var("n", pal.length * 8)
    bd = f.var("bd", New(Lex("flash.display::BitmapData"), [n, 8, False, 0]))
    i = f.var("i", 0)
    with f.while_(i < pal.length):
        f.do(bd.fillRect(New(Lex("flash.geom::Rectangle"), [i * 8, 0, 8, 8]), pal[i]))
        f.add(i, 1)
    mat = f.var("mat", New(Lex("org.papervision3d.materials::BitmapMaterial"), [bd]))
    f.set(mat.doubleSided, True)
    mesh = f.var("mesh", New(Lex("org.papervision3d.core.geom::TriangleMesh3D"), [None, New(Lex("Array")), New(Lex("Array"))]))
    vs = f.var("vs", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < verts.length):
        f.do(vs.push(New(Lex("org.papervision3d.core.geom.renderables::Vertex3D"), [verts[i], verts[i + 1], verts[i + 2]])))
        f.add(i, 3)
    NUV = Lex("org.papervision3d.core.math::NumberUV")
    fs = f.var("fs", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < tris.length):
        # a small triangle inside the swatch (UVs that are all one point make the texture matrix singular)
        uc = f.var("uc", (tris[i + 3] * 8 + 4) / n)
        tv = f.var("tv", New(Lex("Array")))
        f.do(tv.push(vs[tris[i]]))
        f.do(tv.push(vs[tris[i + 1]]))
        f.do(tv.push(vs[tris[i + 2]]))
        tu = f.var("tu", New(Lex("Array")))
        f.do(tu.push(New(NUV, [uc - 2 / n, 0.25])))
        f.do(tu.push(New(NUV, [uc + 2 / n, 0.25])))
        f.do(tu.push(New(NUV, [uc, 0.75])))
        f.do(fs.push(New(Lex("org.papervision3d.core.geom.renderables::Triangle3D"), [mesh, tv, mat, tu])))
        f.add(i, 4)
    f.set(mesh.geometry.vertices, vs)
    f.set(mesh.geometry.faces, fs)
    f.set(mesh.meshSort, 3)
    f.do(gc.m_View.scene.addChild(mesh))
    with f.if_(Self.props.eq(None)):
        f.set(Self.props, New(Lex("Array")))
    f.do(Self.props.push(mesh))
    f.ret(Self.props.length - 1)

    f = C.static_method("dropProp", ["n"], returns=True, fallback=False)
    n, = f.params
    with f.if_(Self.props.ne(None).and_(Self.props[n].ne(None))):
        f.do(Lex("RockRacer").GameCommon.GameClient.m_View.scene.removeChild(Self.props[n]))
        f.set(Self.props[n], None)
        with f.if_(Self.propVel.ne(None)):
            f.set(Self.propVel[n * 2], 0)
            f.set(Self.propVel[n * 2 + 1], 0)
    f.ret(True)

    f = C.static_method("clearProps", [], returns=True, fallback=False)
    k = f.var("k", 0)
    with f.if_(Self.props.ne(None)):
        with f.while_(k < Self.props.length):
            f.do(Self.dropProp(k))
            f.add(k, 1)
        f.set(Self.props, None)
        f.set(Self.propVel, None)
    f.ret(True)

    # spawnTexProp(verts, uvs, tris, pix, w, h): like spawnProp, but textured with a picture the page sends
    # over: `pix` is w*h pixels (row by row, 0xRRGGBB) that become the mesh's BitmapData; uvs are u,v pairs
    # (one per vertex; the page decides which way v runs), tris are a,b,c vertex numbers (one face each).
    # Shares the `props` list, so dropProp / clearProps and moving it by property writes work as for spawnProp.
    # Only one side of a face is drawn (winding decides which), so the page builds its triangles to match.
    f = C.static_method("spawnTexProp", ["verts", "uvs", "tris", "pix", "w", "h"], returns=True, fallback=-1)
    verts, uvs, tris, pix, w, h = f.params
    gc = f.var("gc", GameCommon.GameClient)
    bd = f.var("bd", New(Lex("flash.display::BitmapData"), [w, h, False, 0]))
    i = f.var("i", 0)
    with f.while_(i < pix.length):
        f.do(bd.setPixel(i % w, Math.floor(i / w), pix[i]))
        f.add(i, 1)
    mat = f.var("mat", New(Lex("org.papervision3d.materials::BitmapMaterial"), [bd]))
    mesh = f.var("mesh", New(Lex("org.papervision3d.core.geom::TriangleMesh3D"), [None, New(Lex("Array")), New(Lex("Array"))]))
    vs = f.var("vs", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < verts.length):
        f.do(vs.push(New(Lex("org.papervision3d.core.geom.renderables::Vertex3D"), [verts[i], verts[i + 1], verts[i + 2]])))
        f.add(i, 3)
    NUV = Lex("org.papervision3d.core.math::NumberUV")
    nuv = f.var("nuv", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < uvs.length):
        f.do(nuv.push(New(NUV, [uvs[i], uvs[i + 1]])))
        f.add(i, 2)
    fs = f.var("fs", New(Lex("Array")))
    f.set(i, 0)
    with f.while_(i < tris.length):
        tv = f.var("tv", New(Lex("Array")))
        f.do(tv.push(vs[tris[i]]))
        f.do(tv.push(vs[tris[i + 1]]))
        f.do(tv.push(vs[tris[i + 2]]))
        tu = f.var("tu", New(Lex("Array")))
        f.do(tu.push(nuv[tris[i]]))
        f.do(tu.push(nuv[tris[i + 1]]))
        f.do(tu.push(nuv[tris[i + 2]]))
        f.do(fs.push(New(Lex("org.papervision3d.core.geom.renderables::Triangle3D"), [mesh, tv, mat, tu])))
        f.add(i, 3)
    f.set(mesh.geometry.vertices, vs)
    f.set(mesh.geometry.faces, fs)
    f.set(mesh.meshSort, 3)
    f.do(gc.m_View.scene.addChild(mesh))
    with f.if_(Self.props.eq(None)):
        f.set(Self.props, New(Lex("Array")))
    f.do(Self.props.push(mesh))
    f.ret(Self.props.length - 1)

    return C


# ---------------------------------------------------------------------------
# game side: wrap RCar methods so they call the hooks above
# ---------------------------------------------------------------------------

def hook_game(abc, log) -> None:
    """Adds RCar.chaosPhys and redirects the methods in HOOKS through wrappers:
        X()  ->  CarPhysics.preX(this); this.chaosOrig_X(...); CarPhysics.postX(this)
    Only the trait table changes; the original method bodies are untouched."""
    def string(s):
        if s in abc.strings[1:]:
            return abc.strings.index(s, 1)
        abc.strings.append(s)
        return len(abc.strings) - 1

    def ns(kind, uri):
        si = string(uri)
        for i, (k, n) in enumerate(abc.namespaces):
            if i and k == kind and n == si:
                return i
        abc.namespaces.append((kind, si))
        return len(abc.namespaces) - 1

    def qname(nsi, name):
        si = string(name)
        for i, m in enumerate(abc.multinames):
            if i and m.kind == MN_QNAME and m.ns == nsi and m.name == si:
                return i
        abc.multinames.append(Multiname(MN_QNAME, ns=nsi, name=si))
        return len(abc.multinames) - 1

    pub = ns(NS_PACKAGE, "")
    phys = qname(ns(NS_PACKAGE, PACKAGE), CLASS)
    rcar = abc.instances[abc.find_class("player.RCar")]
    rcar.traits.append(Trait(qname(pub, STATE_SLOT), TRAIT_SLOT, 0))

    for (cls, name), (pre, post) in HOOKS.items():
        inst = abc.instances[abc.find_class(cls)]
        trait = next(t for t in inst.traits
                     if t.kind == TRAIT_METHOD and abc.mn_name(t.name) == name)
        orig = abc.methods[trait.index]
        nparams = len(orig.param_types)
        orig_name = qname(pub, "chaosOrig_" + name)
        code = [("getlocal", 0), ("pushscope",)]
        if pre == "GATE":
            code += [("getlex", phys), ("getlocal", 0), ("callproperty", qname(pub, "gate20"), 1), ("iffalse", "skip")]
        if pre and pre not in ("ROLL", "GATE"):
            code += [("getlex", phys), ("getlocal", 0), ("callpropvoid", qname(pub, pre), 1)]
        code += [("getlocal", 0)]
        for i in range(1, nparams + 1):
            if i == 1 and pre == "ROLL":
                code += [("getlex", phys), ("getlocal", 0), ("getlocal", 1),
                         ("callproperty", qname(pub, "rollFor"), 2)]
            else:
                code += [("getlocal", i)]
        code += [("callpropvoid", orig_name, nparams)]
        if post:
            code += [("getlex", phys), ("getlocal", 0)]
            if name == "CollisionProc":
                code += [("getlocal", 1)]
            code += [("callpropvoid", qname(pub, post), 2 if name == "CollisionProc" else 1)]
        if pre == "GATE":
            code += [(":", "skip")]
        code += [("returnvoid",)]

        m = MethodInfo(list(orig.param_types), orig.return_type, 0, 0,
                       list(orig.options), [])
        if orig.options:
            m.flags |= 0x08  # HAS_OPTIONAL
        abc.methods.append(m)
        mi = len(abc.methods) - 1
        ob = orig.body
        raw, _ = assemble(code)
        body = MethodBody(mi, nparams + 4, nparams + 1, ob.init_scope_depth,
                          max(ob.max_scope_depth, ob.init_scope_depth + 1), raw, [], [])
        abc.bodies.append(body)
        m.body = body
        inst.traits.append(Trait(orig_name, TRAIT_METHOD, 0, index=trait.index))
        trait.index = mi
    log("hooked " + ", ".join("%s.%s" % k for k in HOOKS))
