## How it works

```
tools/patch.py   PYracer.swf → PYracer_chaos.swf
                 • makes the game's private/protected fields public
                 • adds chaosmod.ChaosBridge (ExternalInterface: chaosGet/Set/Call/Describe)
                 • document class RockRacer → ChaosRoot (runs the bridge on startup)
                 • adds chaosmod.CarPhysics (drift + rollover) and hooks player.RCar
                 • faster loading: chaosmod.FaceLookup for the course-mesh face search,
                   parallel texture loads, shorter fake progress bar
tools/carphysics.py  the car physics, written in tools/avm2dsl.py (Python → AVM2 bytecode)
tools/tracks.py      second course: the intro button, track switch, minimap and loading picture (chaosmod.Tracks)
tools/nurburgring/   builds 2.dat, the Nürburgring level, from the track model
tools/violations.py  6 violations instead of 3 (health step, HUD and pop-up texts)
                 (tools/carphysics.py also does the smooth motion: render interpolation + frame rate, see "Smooth motion")
tools/loadspeed.py   the faster-loading patch (see "Loading speed" below)
chaos/bridge.js  JS wrapper: bridge.get("RockRacer::GameCommon.GameClient.oil")
chaos/violations.js  violation queue + flip watcher (the collision pop-up, 6 allowed; see "Violations")
chaos/game.js    game knowledge (paths, isRacing(), fuel helpers)
chaos/engine.js  timer, voting rounds, effect lifecycle, settings
chaos/twitch.js  anonymous read-only Twitch chat (no token needed)
chaos/sync.js    state → overlay (BroadcastChannel + OBS WebSocket)
chaos/effects/   one file per effect + index.js manifest
```

## Loading speed

The "Load is very slow" note in ruffle-rs/ruffle#17639 isn't image decoding.
While building the course mesh (`RTerrain.loopInit`, `RBoundary.InitBoundary`,
`RSea.InitSea`) the game looks up each of ~40,000 triangles with a linear search
over the whole level's face list, about 80 million loop steps. Flash Player's
JIT got through that quickly, but Ruffle's interpreter took ~11 s. `tools/loadspeed.py` rewrites
each search in place into a hash lookup (`chaosmod.FaceLookup.find`). It builds the
same triangles in the same order, and `FaceLookup.lookups` / `builds` / `errors`
are readable through the bridge.

Two more tweaks in the same file:

- **Parallel textures.** PV3D's `BitmapFileMaterial` loaded its 146 textures one
  at a time, and Ruffle completes each `Loader.loadBytes` two frames later, so
  they took ~15 s. Now each load starts as soon as it's queued. They all finish
  before loading does. This is safe because the game creates a fresh material per texture.
- **Shorter fake progress bar.** After loading, the game filled the last 30% of
  the bar over a fixed 8 s (`RLoadingCourse.gameReadyTime` = 10 s, with the READY
  camera hard-coded at 7 s) to hide the texture streaming. `INTRO_MS` in
  `tools/loadspeed.py` (3000) scales both, so the bar now takes 1 s. The 2 s track
  view and the 3-2-1 countdown are unchanged.

Measured from "go now!" to the race: 30 s → 12 s (~4 s loading, 1 s bar,
~7 s track view + countdown).

## Smooth motion (frame rate)

The game simulates at **12 ticks a second** (`RGameClient.Loop` runs `RefreshGame` once per 83 ms of clock: input, every car's `Tick`,
collisions) and **draws 20 frames a second** (the SWF's frame rate). Cars are only placed in their `Tick`, so each pose was drawn for one or
two frames: at top speed the camera moved 300, 0, 300, 300, 0... units per frame. The patched SWF fixes that without touching the physics
(`tools/carphysics.py`, "smooth motion"):

- **Render interpolation:** after every tick (`postRefresh`, a hook on `RefreshGame`) each car's body transform, wheel positions and
  `currState.loc` are recorded. Every frame (`smoothFrame`, before the camera) the body and wheels are put between the last two tick poses
  by how far the clock is into the next tick, and the player's `currState.loc` / `preState.loc.y` are swapped for the in-between values
  while the camera code runs (the chase camera works from them), then put back (`smoothCamBack`). Props and traffic cars that move by
  themselves (`setMeshVelocity`) are drawn as far back. After drawing (`postLoop`, a hook on `Loop`) every true pose is put back, so ticks,
  collisions and the page only ever see real values. A car that moved more than `smoothSnap` (1500) in one tick (a reset) is not slid. The
  picture runs one tick (83 ms) behind the physics; `game.displayLagMs()` says so (the Ambush fly-by is shifted by it).
- **Frame rate:** during the race (and not while the game is paused) `stage.frameRate` is raised to the setting (default 60); menus, the
  countdown fly-in, pop-ups that pause the game and result screens keep the SWF's 20. The game's per-frame counters made for 20 a second are
  gated to 20 a second (`gate20`, "GATE" hooks): the policewoman's message timer (`RGuideWindow.loop`), the info pop-up delay
  (`RInfoWindow.loop`) and the water / terrain / sky texture scrolling (`UVAnimation`). Timeline animations that play during the race
  can't be slowed one by one (this Ruffle has no `MovieClip.isPlaying`), so the rate drops back to 20 while they run: a reset's dark-screen
  fade (`m_scMask`, from `isCarOut` until it is back at frame 1: a reset takes as long as before, ~1.1 s) and the policewoman pop-up's
  slide in / out (guide frames 2-4 and 10+). Other short HUD animations play faster.
- Settings panel, **Motion**: frames per second during the race (20 original / 30 / 40 / 60) and "Smooth motion" (`game.applyMotion`, physics
  tunables `frameRate` and `smooth`). Measured (headless Edge): one `Loop` call (ticks + camera + drawing) ~10-13 ms, so 60 fps holds;
  `chaosmod.CarPhysics::frameMs` / `frames` show the cost and the count. With smoothing the camera step per frame at top speed is even
  (180 ± 7 at 20 fps, 60 ± 8 at 60 fps).
- Physics, fuel, timers and every per-tick tunable are unchanged: the game still steps 12 times a second (raising the tick rate itself would
  have meant rescaling every per-tick speed, friction factor, counter and the mod's `*12` conversions).

## Hyper Speed: engine sound and backfires

The first time the car accelerates (up held, not braking) while already above its normal top speed (`m_MaxVel` before the boost, +2 %),
`chaos/effects/hyper-speed.js` plays `chaos/assets/accel.wav` once (`sounds.play`, whose `onStart` callback gives the moment the clip is
heard). The clip has 28 backfire pops from 4.62 s on; their onset times and loudness are in the `BACKFIRES` table (found by onset detection on
the file and checked against its waveform; re-derive them if the clip changes). Each pop shows a flame prop (yellow-orange-red banded
tongues, scaled by the pop's loudness) at the exhaust for one frame of the game, 50 ms (the stage runs at 20 fps). The exhaust is placed from the
wheel positions (rear panel 182 units behind the middle, 30 to the player's left, 30 up), and the flame moves with the car through
`setMeshVelocity`. With the bus body the exhaust is at the bus's rear; with the Chinese import there is no flame (the sound still plays).
Pops that are skipped: while `isCarOut`, or when the page was stalled for more than 120 ms. The chase camera pulls back as the car speeds up,
so at the start the exhaust is just below the bottom edge of the picture and the flames become visible a moment later. The clip is cut off
when the effect ends. No rebuilt SWF is needed.

## Honk Boosting

`chaos/effects/honk-boost.js` (20 s): while you hold the horn (Space), the car gets the Hyper Speed boost: 3x top speed (`m_MaxVel`) and the
rolling drag divided by 3 (`rollFricScale`), so it keeps accelerating past its normal top speed. The throttle still has to be held; the horn only
lifts the limit. Grip stays at the normal car's, so a boosted car slides and tips in hard turns. The game plays its honk on Space but keeps no key
bit for it (`KeyMask` only has the arrows), so the page tracks Space itself (`chaos/horn.js`, see "Horn fix" below).

- **Letting go:** the game clamps the speed hard to `m_MaxVel` every tick, so the cap follows the speed down by `RELEASE_DECEL` (400 per tick
  per second, ~1.5 s from 3x) instead of snapping back; the drag is normal again at once. When the effect ends while you are honking it snaps,
  like Hyper Speed does when it ends.
- **With Hyper Speed** it stands by (both multiply `m_MaxVel`). If Hyper Speed starts while the horn is held, it takes Honk Boosting's normal
  cap and drag as its base, so nothing compounds. With the UK import / Electric Vehicle it multiplies their top speed. No rebuilt SWF is needed.

## Horn fix (Space + arrow keys)

The game starts its 0.52 s `honk` clip once per Space keydown (`RGameClient.KeyDownHandler` -> `RCar.PlayHornkSound`). A held horn only
sounded continuous because the OS auto-repeats Space (~30 keydowns/s). Pressing an arrow key hands the auto-repeat to that key and the OS never
gives it back to Space, so the horn died within half a second while Space was still held. `chaos/horn.js` (always on, page side, no rebuilt
SWF): once another key has been pressed while Space is held, the page calls `PlayHornkSound` itself at Space's measured repeat rate until
Space is released. Before that the game's own repeats play the horn, so it sounds as before. It makes the same checks as `KeyDownHandler`
(racing, not in the weapon view); `PlayHornkSound`'s own checks still apply, so there is no horn while the car is off the track, stopped, on
autopilot/booster, etc. Spaces typed into the settings panel are ignored. `chaos.horn.held` says whether the horn is held.

## Car physics (drift and rollover)

The patched game has a grip limit on top of its own handling, and it's always on.
In normal driving (accel pads, booster and autopilot included) the game never
reaches that limit, so the handling is exactly as before. Above it, the car slides:

- **Drift:** if a turn asks the tyres for more sideways grip than a vanilla car
  could ever need, the car keeps part of its sideways speed and slides. Grip
  drops a little while it's sliding, the car loses some speed, and it kicks up
  dust with a tyre squeal.
- **Bumps:** gentle car-to-car contact feels the same as before. Hard hits can
  start a slide and spin the car. Very hard side hits can tip it.
- **Rollover:** a violent slide (worse on grass, sand, mud and mountain), a big
  side hit, or a large **drift angle** (the car travelling sideways relative to
  where it points) rolls the car. Past `driftTipAngle` (18°) the car leans into
  the slide, a few degrees later it goes over and tumbles while it's still
  sliding. If it lands on its wheels you drive on. On its side or roof the
  controls lock, and after 1.5 s it rights itself. Normal driving stays at about
  1° of drift, so it never gets near this.
- **Tip load:** the drift beyond `driftTipAngle` charges a "tip load" that grows
  faster the faster the car goes, and the lean torque ramps in as it charges. A
  violent slide at speed goes over almost at once; a tight turn from a standstill
  leans gradually and only flips after about 3 s of staying in it. Easing off
  drains the load.
- **Overspeed rollover:** above `overspeedStart` (1.25x the car's normal top
  speed) any real steering leans the car, with a torque that grows with how far
  over the cap the speed is and with the steering lock (`overspeedTip`). It needs
  no drift angle or tip load, so it works within a few ticks, before a car going
  several times its top speed has left the road: about 1.5x top speed at full lock
  tips it, ~1.8x at half lock. Normal driving never gets near it.
- **Continuous slip:** the `slip` tunable (0 = normal) gives back that fraction of
  the sideways speed the game would cancel every tick, at any steering angle and
  with no threshold. `slipYaw` adds oversteer: the nose swings into the slide,
  which makes the slide grow until the driver counter-steers. Slip is weaker at a
  crawl and builds up to full strength by 60% of top speed (`slipLow`, `slipSpeed`),
  as real tyres slip less at low speed.
- **Counter-steering:** steering toward the slide gives grip back and fades the
  oversteer pull (`counterAssist`, `counterHandle`), so a slide can be caught.
  The pull also ignores the first few degrees of slide (`slipYawDead`), so a slide
  you've caught stays caught, while a bigger one snowballs if you leave it. Holding
  the opposite lock too long swings the car into a slide the other way.

So an effect only needs to push the car past vanilla values, for example
`bridge.set(game.player("m_MaxVel"), 900)` or a higher `m_TurnFact`. Restore
them in `stop()`. Helpers in `chaos/game.js`:

```js
chaos.game.kickPlayer(150, 10, 0)     // shove right + spin (deg/tick; the game runs 12 ticks/s)
chaos.game.kickPlayer(0, 0, 70)       // tip it over
chaos.game.physicsState()             // { roll, spin, sliding, over, J, grip, ... }
chaos.game.setPhysics("slip", 0.9)         // tunables: TUNABLES in tools/carphysics.py
chaos.game.setPhysics("enabled", false)    // turn the whole layer off
```

`chaos/effects/slippery-road.js` is a small example: it sets `slip` and `slipYaw`
for 25 s and puts the old values back in `stop()`.

If a physics hook ever throws, the game carries on. The message goes to
`chaos.game.getPhysics("lastError")` and the count to `getPhysics("errors")`.

## UK import

`chaos/effects/double-decker-bus.js` turns the player's car into a red double-decker bus
for 30 s. The mesh is generated in `chaos/effects/bus-model.js` (coloured cells on one
convex box, so the game's painter-style sorting never has overlaps; it's not a loaded
model, tweak the numbers at the top of the file). The patched game builds it with
`chaosmod.CarPhysics.applyBody()` (`tools/carphysics.py`) and `restoreBody()` puts the car
back:

- The game's meshes are textured, so the bus's palette becomes a tiny bitmap and each face
  gets a small UV triangle inside its swatch. UVs that are all one point make the texture
  matrix singular and the colours come out as garbage.
- The wheels are the game's own, moved onto the bus axles by swapping
  `RPlayerType.WheelOffset[style]` for the duration of `SetRenderObjectLoc` only (it's shared
  by every car of that style). Don't write a wheel mesh's `scale` at runtime: that rebuilds its
  transform from stale Euler angles and leaves the wheel crooked until the next pose update.
- The chase camera sits 200 behind the car's origin, so the body is shorter than a real bus and
  sits forward of the origin; the camera is also pulled back/up and re-aimed while a body is on.
- Slow: 62% top speed, 20% engine acceleration, 30% rolling drag (about 7 s to top speed
  instead of 2.5 s).
- Top-heavy: the physics layer's grip basis (`chaosPhys.baseMaxVel`) is set far below the
  bus's real top speed, so near top speed hard steering leans it (overspeed rollover) and it
  goes over in about a second. Gentle steering or lower speed is fine.
- A bus lying on its side or roof for 1.2 s is put back on the track with the game's own
  `ReturnToTrack()`.

## More Fuel

`chaos/effects/more-fuel.js` (30 s): once a second there's a 40% chance a fuel barrel is
dropped on the track about 2 s of driving ahead of the car (4500–12000 units, a little
off the racing line). Barrels are the game's own pickups (`RTreasure`, type `TREE3`),
created by `chaosmod.CarPhysics.spawnBarrel(dist, side)` (`tools/carphysics.py`): it
walks `dist` units along the track's waypoint path (`m_Terrain.m_path`, ~15000 units
between points) in the direction the car faces, so it works around bends, and refuses
spots off the map. When the effect ends, `clearBarrels()` hides the ones that were
never collected, so none are left on the road. Needs a rebuilt `PYracer_chaos.swf`.

```js
chaos.game.spawnBarrel(6000, -200)   // 6000 ahead, 200 to the side
chaos.game.clearBarrels()
```

## Infinite Fuel

`chaos/effects/infinite-fuel.js` (30 s): the tank never runs down, so there is no need to pick up barrels or to
charge the Chinese import's battery (the same gauge). Every frame `oil` is topped up to `maxOil` and the HUD gauge
is redrawn (`game.setFuel`), so other fuel costs (Leaky Fuel Tank, Chinese import drain, the police bribe) are
paid back at once. The tank is left full when the effect ends.

**Up + Down exploit (always fixed, not part of the effect):** the game burns fuel only when *exactly one* of up /
down is held (`RGameClient.KeyMask & KEY_UP` xor `KEY_DOWN`). With both held it neither accelerates, brakes nor burns
fuel, but the car keeps its previous throttle state, so press up, add down, and it drives on for free.
`ChaosEngine._guardFuelExploit` (`chaos/engine.js`) now burns fuel at the game's own rate (12/s) every frame while
both keys are held and the car is moving (over 100 units/s). It does nothing while the game is paused.

## Heavy Traffic

`chaos/effects/heavy-traffic.js` (30 s): SUVs and vans drive along the road ahead of you at 35–60% of
the car's normal top speed (each car has its own speed; a car stuck behind a slower one matches it).

- The cars in the map are baked into the terrain mesh (that's why they never move), so there is nothing
  to "unfreeze". `chaos/effects/traffic-cars.js` holds a copy of one SUV and one van, taken from the
  terrain data. Their faces use car atlases that Pyongyang's map has as terrain materials 4–9 (three colours each); the
  Nürburgring level has no such materials, so the six 512 × 512 pictures are kept as files in `chaos/assets/traffic`
  (copied out of `1.dat`: `safari_*` = SUV, `car02_UV_*` = van) and `chaos/effects/traffic-textures.js` sends them to the
  game as materials (`CarPhysics.makeTrafficMat(pix, w, h)`, at 256 × 256, one picture per tick) the first time a traffic
  effect starts. Heavy Traffic and Road Rage use it, so the cars look the same on every course.
  `chaosmod.CarPhysics.spawnTraffic(verts, uvs, tris, mat)` (`tools/carphysics.py`; `mat` is a `makeTrafficMat` number) turns
  that into a `TriangleMesh3D` in the scene; `dropTraffic(n)` / `clearTraffic()` remove them. Needs a rebuilt
  `PYracer_chaos.swf`.
- **One-way courses (Nürburgring, any track but 1; `common.RGameCommon::g_TrackID`):** there are no oncoming lanes. All cars drive
  the track's way in three lanes (offsets −600, 0, 600; the road is ~2300 wide) at 115–150% of the normal top speed (so
  faster than the player, and they would only ever drive away if they spawned ahead): they appear 9000–17000 units
  *behind* the player and overtake, are removed 26000 away, up to 14 at a time, with a higher turn rate (2.6 rad/s).
  A car that hits the player from behind pushes it forward (same collision as above).
- The game moves the meshes, not the page: `chaos.game.setMeshVelocity(0, n, vx, vz)` (`chaosmod.CarPhysics.setVel`, stepped in
  `stepKin`, called from the `CameraControlLoop` hook) moves a mesh by the game time since the last frame (`RGameClient.preticktime`,
  83 per tick), not at all while the game is paused. Reason: the player and the chase camera only move once per tick (12 a second)
  while the scene is redrawn at the SWF's 20 fps, so meshes the page nudged every browser frame glided against a stepping
  world and looked laggy. The effect steers (heading via `rotationY`, velocity) and reads `traffic.N.x/.z` back. Needs the rebuilt SWF.
  A mesh faces −z at `rotationY` 0, and the world's x axis runs right to left on screen, so for a
  heading (hx, hz) the rotation is `atan2(-hx, -hz)` in degrees.
- Cars follow the track's waypoint path (`m_Terrain.m_path.m_lPath`). That line runs along the middle of
  the road (the double yellow line). The road has three lanes per direction (lane lines at about −440 and
  −880, road edge around −1350), so the lane centres used are offsets −265, −660 and −1060 (measured by
  placing test cars next to the markings). They steer towards the next waypoint with a
  limited turn rate, so they round the bends.
- About half of the cars are oncoming: they follow the same path the other way round, in the lanes of
  *their* right-hand side (offsets −150, −640 and −1040 for them; the yellow line sits a bit off the path's
  centre), which is the player's left
  (the lane offset is applied perpendicular to the car's own heading, so reversing `dir` flips the side).
- Cars appear 10000–20000 units ahead and are removed when they are far away or well behind. Up to 18
  at a time. Hitting an oncoming car is treated like hitting a wall (the car's own speed isn't added).
- Collisions are done in JS: the player is pushed out of a car it overlaps and the part of its speed
  (relative to the car) that goes into the car is removed (with a little bounce). So running into the
  back of a car slows you to its speed.

To rebuild the car data after the map changes, the faces are the ~90-face clusters (SUV) and ~86-face
clusters (van) that use terrain materials 131–136 (`m_Terrain.m_resMap`: `m_lVtxBuf`, `m_lUvsBuf`,
`m_lTrisBuf`, `m_lGeometryfaces[i]._mtl.id`), turned so the long axis is +z.

## Pot Holes

`chaos/effects/pot-holes.js` (30 s): ragged dark pot holes (about 190-270 units across) keep turning up on the
road 9000-17000 units ahead, mostly in the player's lanes (20% in the oncoming ones), up to 14 at a time, and are
removed once they are behind you. Driving into one (the car's path since the last frame is tested against the
hole's circle, so a fast car can't jump one). Crawling over a hole slower than 600 units/s (a sixth of top speed,
`MIN_HIT_SPEED`) does nothing; that hole is then ignored for good. At speed:

- one random wheel disappears (`m_FLWheelObject` etc. `.visible`; hidden every frame because the game's LOD code
  shows all four again now and then) and is thrown off the car as a loose wheel that bounces away down the road,
- you get a **penalty**: `game.addTimePenalty(5)` moves the HUD timer's start time (`m_TimerView._stime`) back
  and the player's `m_LapTimes[0]` with it (the finish screen shows `m_LapTimes[lap] - m_LapTimes[0]`, not the HUD value),
  so the clock jumps +5 s and the finish time agrees, and `game.penalties` counts them; the engine also
  fires a `penalty` event (`{ count, seconds, wheel }`),
- the car grinds to a halt (its velocity is scaled down every frame, then held at 0 whatever the throttle does)
  and 1.2 s later is put back on the track with the game's own
  `ReturnToTrack()`; the wheel comes back with it. The holes near where the car is put down are removed, and it
  can't hit one for 1.5 s.

The holes and the loose wheel are flat-coloured meshes from `chaosmod.CarPhysics.spawnProp(verts, tris, pal)`
(`tools/carphysics.py`; `dropProp(n)`, `clearProps()`), moved with plain property writes
(`chaosmod.CarPhysics::props.N.x ...`). Needs a rebuilt `PYracer_chaos.swf`.
Track helpers (waypoint path, lanes) shared with Heavy Traffic are in `chaos/track.js`. The wheel-pop crash itself (loose wheel,
halt, respawn) is `chaos/wheel-crash.js`, shared with Chinese import.

```js
chaos.game.spawnProp(verts, [0, 1, 2, 0], [0xff0000])   // one red triangle, returns its number
chaos.game.clearProps()
chaos.game.setWheelVisible(1, false)                    // 0 FL, 1 FR, 2 BL, 3 BR
chaos.game.addTimePenalty(5)
```

## Military Checkpoint

`chaos/effects/military-checkpoint.js` (60 s, it ends itself once you are 6000 units past it and the men are done): one
checkpoint is set up 17000-21000 units ahead along the track's waypoint path (so it works round bends). Four rows of grey
concrete barriers cross the road, each with a 760-wide opening, and the openings alternate between a little right and a
little left of the road's middle (`GAP_CENTERS`): a slalom. A police van (flashing lights, no siren; `police-van-prop.js`)
stands on the right-hand verge between the first two rows.

- **The barriers are just an obstacle.** Nobody stops you and there is no cutscene. Driving into one puts the car back where it
  was and holds it for `BUMP_HALT_MS` (the car's path since the last frame is sampled against the barriers). A car that already
  touches a row (it was stopped there) can drive out of it. Hit checks are skipped while the game is putting the car back on the
  track (`isCarOut`) and when the car jumps more than 1500 units in a frame.
- **Three trollface men chase you.** When you come within `TRIGGER_DIST` (3500) of the van, three Griefer trollface men
  (`troll-runner-model.js`: the gunman's white stick man and face, no RPG, 2/3 of the Monument man's size) get out of the van one
  after the other (`EXIT_GAP_MS`) and run after you at 62/66/70% of the car's top speed (`m_MaxVel`, so it follows Hyper Speed).
  At full speed they fall behind and give up at `GIVE_UP` (12000) away. The game moves them itself (`setMeshVelocity`), like the vans.
- **Too slow = caught.** A man within `CATCH_DIST` of your car while you are slower than he is: the Traffic stop
  (`forced-police-stop.js`, which exports `currency`, `payBribe` and its timings): the car is forced to a halt, the policewoman
  pop-up says "Police! Pull over! Papers, please.", the men stand round the car, the bribe is taken from the tank and you are
  let go; the men run back to the van. The engine fires `checkpoint` events (`{ result: "hit" | "chase" | "caught" | "gave_up" }`)
  and the Traffic stop's `policestop` events.
- The barriers are flat-coloured meshes (`spawnProp`). The van is a textured model: `chaos/assets/police-van.png` is the
  unwrapped model (POLIZEI on top, POLICE below; only the top half is used), `chaos/effects/police-van-model.js` cuts the
  side, roof, rear and windscreen out of it by pixel rectangles (`PIECE`) and builds the van's profile from them: low bonnet,
  sloping windscreen, flat roof, vertical rear (`SIDE` holds the profile in picture pixels). The page loads the
  picture, reads its pixels with a canvas and sends them to the game with `chaosmod.CarPhysics.spawnTexProp(verts, uvs,
  tris, pix, w, h)` (`tools/carphysics.py`), so it needs a rebuilt `PYracer_chaos.swf` and nothing but static files. If the
  van ever shows up upside down or inside out, flip `FLIP_V` / `FLIP_WINDING` at the top of `police-van-model.js`.

```js
chaos.game.spawnTexProp(verts, uvs, [0, 1, 2], pix, 256, 128)   // textured mesh, pix = 0xRRGGBB per pixel, row by row
```

## Chinese import

`chaos/effects/electric-vehicle.js` (40 s): the player's car turns electric.

- **Yellow body:** the "yellow car texture" is the yellow SUV of the map's own car atlases (terrain material 6, the
  one Heavy Traffic uses). The SUV mesh from `traffic-cars.js` (turned half a turn so its nose is +z, as in the player's car
  space) replaces the car's body through `chaosmod.CarPhysics.applyBodyTexPlayer(verts, uvs, tris, mat, wheels)`
  (`tools/carphysics.py`; `restoreBodyPlayer()` undoes it, same as the bus). The SUV has its wheels baked in, so the game's own
  wheels are hidden while it is on. The car's speed is never touched, so it keeps its speed through the swap. Needs a rebuilt
  `PYracer_chaos.swf`.
- **Faster:** top speed x1.12 (`m_MaxVel`), engine acceleration x2.5 (`m_Accel`): from a standstill the cap is reached in
  about 0.7 s instead of 2.4 s. The physics layer's grip speed goes up with the cap, so it doesn't slide at its own top speed.
  Re-applied to a new car after a restart; `stop()` puts the normal values back.
- **Poles:** wooden poles with a green charger box (lightning bolt) and cross arm stand on both verges (`POLE_LAT_RIGHT`
  -1560 / `POLE_LAT_LEFT` 1420 from the path), every ~2400 units on a fixed lattice along the waypoint path (so they are the
  same poles each lap). They are made 22000 units ahead and dropped 4000 behind (`spawnProp`, dropped one by one so other effects' props
  stay).
- **Charging:** the car's sideways offset from the path is measured every frame. In the outermost lane of either
  carriageway (offset below -880 or above +860, next to the road edge where the game puts you back on the track) the fuel
  goes up 150 per second (a barrel is +300, the tank holds 1000), on the usual oil gauge. Nothing is charged while the
  game is putting the car back on the track (`isCarOut`). The engine fires a `charging` event (`{ on }`).
- **HUD icon:** the barrel picture beside the fuel gauge (an unnamed shape in `mc_InfoWnd`, bitmap 48) is hidden and a
  lightning bolt (a drawn Sprite, `chaosBolt`, child of `mc_Oil`) takes its place: `chaosmod.CarPhysics.setOilIcon(on)`,
  `chaos.game.setOilIcon(on)`. The game rebuilds the gauge now and then, so the effect re-applies it every 250 ms; the
  barrel comes back when the effect ends.
- **Energy use:** the game takes 12 fuel/s while the throttle or brake is held; the electric car takes `EXTRA_DRAIN_PER_SECOND`
  (18) more, about 30/s in all (measured). Not while charging.
- **Fuel barrels crash the car:** the patched game counts collected barrels (`chaosmod.CarPhysics::oilPickups`, a hook on
  `RGameClient.addOil`, so it needs the rebuilt SWF). Collecting one while the effect is on gives the same wheel-pop crash as a
  pot hole (shared code in `chaos/wheel-crash.js`, also used by Pot Holes): a wheel comes off and bounces away, the car grinds to a
  halt and 1.2 s later is put back on the track. Then 10% of the tank's capacity (`BARREL_ENERGY_LOSS`, 100 of 1000) is
  taken off. The barrel's own +300 still counts, and there is no time penalty. The SUV's wheels are part of its mesh, so
  the lost wheel's faces are left out of the body until the car is repaired (`WHEEL_TRIS`). The engine fires a `barrelcrash` event.
- **Charging effect:** while charging, thin white/cyan/yellow lightning bolts crackle around the car. Six zig-zag bolt props are
  made at the start (`spawnProp`), and every 70 ms four random ones are moved to random spots round the car and shown, the rest hidden.

## Traffic stop

`chaos/effects/forced-police-stop.js` (60 s cap; it extends itself during the stop and ends once the van has driven away): a police
van (the Military Checkpoint's textured van, with a flashing red/blue roof bar made of two `spawnProp` boxes) appears 9000-11000
units *behind* you along the waypoint path, so it is out of view, and follows the road in the middle lane at your speed + 1100
(at least 2000 units/s).

- **Catching up:** within 3500 units it aims at you instead of the path, passes on the side of the road with more room (the
  player's lane decides) and, once it is far enough ahead (`need`, worked out from both speeds so the cars end up `FINAL_GAP` = 480
  apart), cuts in front of you.
- **Forced stop:** from then on the car's velocity is damped (`TAU_PLAYER` 0.2 s) and held at 0 after 0.7 s whatever the throttle
  does (the game's throttle fights the damping a little, hence `STOP_EXTRA_S`), while the van brakes and settles 480 ahead. If you
  are still rolling, the van is kept at least 480 ahead, so you never run into its tail. Skipped while `isCarOut`. The policewoman
  pop-up says "Police! Pull over!"; 2.3 s into the stop the bribe is taken and the pop-up says what was paid; at 4.3 s you are free.
- **Bribe:** 20% of the tank's capacity (`BRIBE_SHARE`, 200 of 1000; at most 90% of what is left, nothing if the tank is
  nearly empty) comes off the oil gauge. It is **electricity** while Chinese import is active (the battery is the same gauge),
  otherwise **oil**. The engine fires `policestop` events (`{ phase: "stopped" | "paid" | "left", currency, amount }`).
- Then the van drives off along the path faster than you can go (>= 4500 units/s) and is dropped 14000 units away.
- If you are put somewhere else while it is chasing (more than 26000 away), it is placed behind you again.
- The van and its lights are moved by the game in step with its ticks (`setMeshVelocity(1, n, vx, vz)`, see Heavy Traffic); the effect only
  writes positions to teleport (spawn, keeping the gap, settling into the final spot). Needs the rebuilt SWF.

## Road Rage

`chaos/effects/road-rage.js` (45 s; it ends itself once the car has dropped back or driven off): an angry driver (the SUV or
van of Heavy Traffic, `spawnTraffic`) appears 9000-11000 units *behind* you on the waypoint path, so it is out of view, and
catches up at your speed + 1400. Within 3500 units it **tailgates** you (430 behind, weaving a little). After a random wait
(1.5-4.2 s, only while you move faster than 900 units/s) it picks at random:

- **Bump (40%):** it speeds up to your speed + 1000 and drives into your rear. The shared collision code
  (`collide()`, exported from `heavy-traffic.js`) shoves you up to its speed, and a hard hit also kicks the car
  (`game.kickPlayer`, sideways speed and yaw spin, random side). It then hangs back for 0.9 s and tailgates again.
- **Brake check (30%):** it overtakes on the side with more room, cuts in 1000 ahead of you, lines up with your nose and brakes
  hard (4500 units/s^2) to 30% of your speed for a second. If you don't brake you run into its tail.
- **Block (30%):** the same at 650 ahead; it then keeps in front of your nose however you steer and slows to a crawl over 3 s
  to try to stop you, for 6 s. Rear-ending it slows you to its speed.

After a brake check or a block it speeds off ahead and, once 14000 units away, comes back from behind (out of view) for another
round. If you get past it while it is in front it drops back and tailgates. When the effect's time is up it drops back (or drives
off if it is ahead) and is removed once 12000 units away. Hit checks are skipped while `isCarOut`. The engine
fires `roadrage` events (`{ phase: "chase" | "tailgate" | "bump" | "brakecheck" | "block" | "fled" | "leaving" }`). The steering helpers
(path following, `turnToward`, `carBehind`, `follow`) are shared with Traffic stop and Police Chase in `chaos/chase.js`. No rebuilt SWF is needed.

## Police Chase

`chaos/effects/police-chase.js` (45 s; ends itself like Road Rage): the same chase as Road Rage (a van spawns 9000-11000 units behind you,
catches up, tailgates 430 behind, comes back from behind after it has overshot or fled, drops back at the end), but the police have one
trick, the **PIT manoeuvre**, instead of Road Rage's three. The car is the police van with the flashing roof bar
(`chaos/effects/police-van-prop.js`, shared with Traffic stop; it's a `spawnTexProp`, moved by the game like the other chase cars).

1. **Align:** after the random wait (1.5-4.2 s, only while you move faster than 900 units/s and are not flipped or still slippery) it
   picks the side of the road with more room and draws alongside: centre 270 behind your middle (its nose just behind it) and 330 to the
   side. It copies your speed and lateral position, but brakes only at 3500 units/s^2 (`ALIGN_BRAKE`), so a hard brake sends it past
   you and a heavy swerve stops it lining up (it gives up after 5 s). Lined up for 0.5 s it commits.
2. **Strike:** it holds its speed (`max(its speed, yours)`: it no longer slows down with you) and swings into your rear quarter at 0.6 rad/s.
   It gives up if you brake (its nose gets past your middle), if you get 800 away sideways, or after 1.5 s.
3. **PIT:** contact with its nose at most 60 units ahead of your middle. Your car is knocked sideways away from the van (`kickPlayer`
   lateral 70) and tipped straight over (roll kick 70 deg/tick, same sign as the shove, so it always goes over). No yaw spin and no
   slippery tyres: it is a pure rollover, the tyres keep their normal grip throughout. Contact that is not a PIT (you braked, the nose is
   further forward) is only a side-swipe.
   **The double-decker bus is never pitted:** the van bounces off (shared `collide()` shoves, nothing else).
   **After a PIT you wait 7 s** (`HOLD_MS`): your speed is damped to 0 within 0.7 s and held there (whatever the throttle does), the van
   brakes to a stop beside you, the effect doesn't run out meanwhile, and the policewoman's pop-up says "You cannot escape!" for the whole wait.
   That pop-up *is* the flip's violation (one penalty point; the usual "Citizen, you are breaking the car!" is muted for this flip via
   `engine.violations.muteFlip()`).
   **Once the 7 s wait is over you are caught and the effect ends:** the van switches to its "leave" behaviour (drops back, removed
   when far away) and the chase does not resume.
4. After a miss (not a PIT) it hangs back (500 further for 1.2 s) and tries again.
   If it ends up in front of you it speeds off and returns from behind.

Collisions are skipped while `isCarOut`. Events: `policechase`
(`{ phase: "chase" | "tailgate" | "align" | "strike" | "pit" | "deflected" | "missed" | "fled" | "released" | "leaving" }`; `released` = the 7 s wait is over (then `leaving` follows and the effect ends); `pit` has `side` -1/1 = your car
was shoved left/right, `missed` has `reason` "braked" / "swerved" / "timeout" / "evaded", `deflected` has reason "bus"). No rebuilt SWF is needed.

`chaos/slip.js` (the slippery-tyre holder set) is now used by Slippery Road only; Police Chase no longer touches the tyre physics.

## Monument to Kim Jong Il

`chaos/effects/kim-monument.js` (75 s): a bronze statue on a granite pedestal with three bunches of flowers in front of it appears 17000-21000
units ahead on the road (along the waypoint path, so it works round bends), a little off the middle (random side), facing you. The game's
policewoman pop-up says **"Exit and pay respects to Kim Jong Il!"** (the effect's only message, shown for 6.5 s).

- **Pay respects:** stop (slower than 400 units/s) within 1900 units in front of the steps (up to the pedestal's side, 1000 either side of its middle).
  The car is brought to a halt ("You leave the car and bow before the leader.") and a **stick man with the Trollface for a head** climbs out of
  it (on the side nearer the monument), walks up to the front of the steps, bows, walks back and gets in again (about 11 s). Then the pop-up says
  "The leader approves. Carry on, comrade." and you can go. The effect doesn't time out meanwhile and the monument goes away 7000 units past it.
- **Disrespect:** driving past at speed (250 units beyond the steps) or running into the steps (the car is put back and held for 0.9 s) shows
  "Disrespect! The police are coming." and starts the **Police Chase** effect (`engine.trigger("police_chase")`: the PIT chase runs on its own from
  there, this effect only keeps the monument standing until you are well past it).
- The statue is a textured model (`chaos/effects/kim-statue-model.js`, `spawnTexProp`) made from a photogrammetry scan with Blender (`tools/statue/`);
  the steps, pedestal and flowers are flat-coloured `spawnProp` boxes. Everything is written once and never moved. The statue is only drawn
  within 13000 units (each triangle costs frame time). No rebuilt SWF is needed.
- The stick man (`chaos/effects/stick-man.js`, picture `chaos/assets/trollface.png`, the English Wikipedia Trollface): the body is 19 pre-built
  flat-coloured poses (a 10-frame walk cycle, 3 stages of rising from the seat, 6 stages of the bow), all hidden except the current one, which the
  page moves and turns every frame; the head is one textured mesh (a thin solid head: the face as a 28-sided disc along the line art in front,
  a black back and rim) that turns with the body, so you see the face only when he looks your way (on the walk back), and nods forward with the torso
  in the bow. Spawned with the statue (about 0.2 s once) and dropped with it. Sizes and timings are constants at the top of
  the file (`D`, `WALK_TARGET_S`, `BOW_*_S`, ...); the walk is sped up (up to 420 units/s) when the car stopped far away. If the picture cannot be loaded
  the car is simply held for 5.5 s as before. No rebuilt SWF is needed.
- Collision and pass checks are skipped while `isCarOut`. Events: `monument`
  (`{ result: "appeared" | "paid" | "disrespect", reason }`; `reason` is "crashed" or "drove past").
- `frameAt` / `worldAt` / `alongOf` / `latOf` (a frame on the path: position, direction, along / sideways) now live in `chaos/track.js` and are
  shared with the Military Checkpoint.

## Griefer trollface

`chaos/effects/assault.js` (45 s): a white stick man (the Monument's, with a different face, `chaos/assets/gunman-head.png`) with an RPG-7 appears
12000-15000 units ahead on the verge of the road (random side), launcher on his shoulder, and turns to watch you come. He is drawn 3 times life size
(`SCALE` in `assault-model.js`) so you can see him from far away.

- **The shot:** at a random moment (you are 2800-8000 units away, picked per attack; he also fires after 8 s if you stopped out of range but within
  9000) he swings the launcher down onto you (0.9 s), holds it on you for a random 0.25-1.3 s and fires: `rpg_fire.wav`, back-blast and smoke, then a
  rocket flying straight at 4200 units/s with a smoke trail. The rocket is **led**: it is aimed at where the car will be if it keeps its velocity (and
  carries on accelerating until its top speed): the exact intercept point, found by bisection on `|car(T) - muzzle| = ROCKET_SPEED * T`. Swerve, brake or
  speed up after the shot to dodge it.
- **Hit your car:** a rocket that touches it explodes (`rpg_explosion.wav`, a fireball 1.7 times bigger, smoke) and **the car blows up**: all four wheels fly off
  (`WheelCrash.scatter()`), the body and wheels disappear (the game re-shows `visible` every frame, so `game.setCarVisible(false)` sets the `hideCar` physics tunable and
  `CarPhysics.postLOD` hides the meshes again; never scale them), and the car is halted. 2.2 s later it is put back on the track with `ReturnToTrack()`, as after a pot hole. It is not flipped, and
  that is **one violation** ("Quit fooling around!"). An explosion within 380 units of the car that is not a direct hit (a near miss, or another vehicle blowing up
  next to you) only shoves it (`kickPlayer(35, 3, 0)`). Nothing is done to it while `isCarOut`.
- **Hit another vehicle:** the rocket explodes on the first vehicle it reaches, yours or one registered with `engine.targets` (`chaos/targets.js`: an effect calls
  `engine.targets.provide(id, () => [{ key, x, z, hx, hz, halfLen, halfWid, hit }])` in `start()` and `withdraw(id)` in `stop()`; the rocket follows each
  vehicle from where it was last frame, so fast ones can't slip through). The vehicle is gone in the fireball and its effect reacts through `hit()`:
  **Heavy Traffic** loses that car and carries on; **Road Rage**, **Police Chase** and **Traffic stop** end (in a forced stop you are free to go at once). The
  Military Checkpoint's van is not a target. A rocket that hits nothing explodes where it lands (or 2500 units beyond where it was aimed). The explosion volume
  falls with distance to the car.
- After the shot he lowers the launcher and stays until you are 3000 units past; 4-7 s later another attacker appears (the same meshes are reused).
  No new attack starts in the last 8 s, and an attack that has begun is always played to its end.
- Meshes (game props, written by the page every frame): 8 body poses (launcher muzzle-up on the shoulder -> levelled -> recoil, arms solved with two-bone IK to
  the launcher's two grips, so hands and launcher always match), the head (same builder as the Monument's stick man, `loadHead`), the launcher (320
  triangles) and the rocket (160), both baked from the RPG-7 FBX with `tools/rpg/bake.py` (Blender: decimate, flat colour per material,
  `chaos/assets/rpg.json`), flames, a fireball (2 spheres) and a pool of 14 smoke puffs (`scale` property writes). The rocket is moved by the game's own
  tick (`setMeshVelocity`) and hit-tested every frame along its path against the car's box. No rebuilt SWF is needed.
  The rocket, explosion, smoke and wreck code lives in `chaos/effects/rocket-fx.js`, shared with the Ambush's TOW missile.
- Sound: `chaos/sound.js` plays the clips (`chaos/assets/rpg_fire.wav`, `rpg_explosion.wav`) with Web Audio, separate from the game's Flash audio, so
  it works as static files. Events: `assault` (`{ phase: "spawn" | "aim" | "fire" | "hit" (your car) | "destroyed" (another vehicle; `owner` = its effect id) | "near" | "miss", distance }`, `distance` = how far the blast was from the car).

- Police siren: every police van of Traffic stop and Police Chase (so also the Monument's chase) loops `chaos/assets/police_siren.mp3` (`sounds.loop`,
  started in `createVan`, volume set each tick in `flashVan` from the distance to you: full within 2000 units, fading to 10 % at 14000, stopped in `dropVan`;
  it mutes itself if the effect's tick stops, e.g. while paused). The Military Checkpoint's van has no siren. `sounds.load/play` take a file name with an
  extension as it is (`.wav` is added only to bare names).

## Spike Strip

`chaos/effects/spike-strip.js` + `spike-strip-model.js` (40 s): the Griefer trollface man (same white 3x stick man and `gunman-head.png` face) without
his RPG. He appears 11000-14000 units ahead on the verge of the half of the road you are driving in, holding a folded black-and-yellow pack, and
turns to watch you come.

- **The throw:** when you are a random 2600-5200 units away (picked per attack, counting the throw time; after 7 s anyway if you stopped within
  7000) he turns to the road and throws (0.6 s). The strip spreads out like an accordion strip (0.45 s) across **three lanes**: from his verge to just
  past the centre line, i.e. your half of the Pyongyang road (dodge into the oncoming half). On the Nürburgring it is the same width (1450) from his
  side, so the far side stays open. Only the part already spread out counts, so you can slip past the tip while it is still spreading.
- **Driving over it** (the car's tyre box is swept along its path since the last frame, so it can't jump the strip; not while `isCarOut`, and a jump of
  more than 900 units, a reset, is not a crossing): the tyres burst (`tire.wav`, rubber smoke) and that is **one violation**,
  counted without the policewoman pop-up (`violations.reportSilent` -> `game.silentViolation()`: the game's own damage handler, then the pop-up is put back as it was; the whistle still plays). The car **breaks down**: it drags to a halt (speed time constant 0.35 s, shimmying with `kickPlayer` kicks that alternate sides) and is
  stopped dead after 1.1 s at the latest, then held on that spot whatever the throttle does (velocity 0 and the position put back every frame: a
  velocity write alone lets the throttle creep it on between writes) until 5 s after the burst; then the tyres are fixed and you drive on.
- Once you are 700 past (or your tyres are fixed, or after 15 s) he pulls the strip back in (0.8 s), holds the pack again and is gone when you are 2500 past; 3-6 s later
  another man appears. No new attack in the last 9 s; an attack that has begun and the flat tyres always play out.
- Meshes: 7 body poses (hold, 4 throw frames, holding the cord, pulling) with IK arms, the head, 8 strip segments (alternately black / yellow, two rows of
  steel spikes) and 8 smoke puffs, all `spawnProp` props written by the page. No rebuilt SWF is needed.
- Events: `spike_strip` (`{ phase: "spawn" (side) | "deploy" | "hit" (speed) | "stopped" | "dodged" | "retract" | "repaired" }`). Tune the constants at the top
  of `spike-strip.js` (`DEPLOY_MIN/MAX`, `ROADS`, `BROKEN_MS`, `HALT_TAU_S`, `HALT_MS`, `WOBBLE_*`).

## Ambush

`chaos/effects/ambush.js` + `ambush-model.js` (one shot per activation, played to its end): an **M150A1** (an M113 armoured carrier with a TOW
launcher on its roof) parks **as far away as it can while it can still see you**, turns to face you and fires.

- **Where:** on **any road of the level** — also roads the race doesn't use, or that you have already driven through — the farthest road
  spot (up to 55000 units) with a clear **line of sight** from its launcher (230 above the spot) to your car (80 above it) where you are when
  it is triggered. Lines are tested against the level's drawn meshes (`terrain.map` + `boundary.map`: buildings, hills, monuments, the
  ground) by `chaos/los.js`; that data, and ~3800 (Pyongyang) / ~1300 (Nürburgring) road spots sampled over every road material, each with the
  point it drives in from (grass nearby with a clear way in, else further along the road), are made from the level files by
  `tools/ambush/los.py` (`chaos/assets/los-1.json`, `los-2.json`; rerun it if a level changes). The search tests spots from the farthest in,
  4 ms a frame (~1-3 s); among the first 12 that see you, one that also sees where you will be in 3.5 s (straight on at your speed) is
  taken first. It appears at that spot's drive-in point, drives to the spot (tracks: it turns on the spot and slows for sharp turns) and
  turns to face you.
- **The shot:** the moment it is in position, facing you and **still seeing you** (rechecked every 150 ms) it fires a TOW missile at
  **where your car is at that moment** — no lead, so if you keep driving straight at it (or straight away from it) along that line you meet
  it: swerve. If it hasn't seen you for 4 s it drives back out and another spot is searched for. It never fires at a car closer than 1200.
  `bgm_71_tow.wav`, a flash out of the tube and back-blast smoke; the missile (drawn 2.2x) flies at **14000 units/s** (~4x the car's top
  speed), drops from the launcher to 100 above the ground over the first 1400 units and then follows the ground at that height (a straight
  line to the aim point flew over a car coming towards it; a level one hit the Nürburgring's crests; 100 still hits a car and clears the
  barriers). It flies on 30000 beyond the aim point (a car driving away along the line is still caught; flights of 6 s happen) and explodes
  on a **wall** (`los.clear(..., true)`: steep triangles only) or the ground. In flight it shows **two flames, left and right** (the TOW's
  flight motor has two side nozzles, angled out: one banded white/yellow/orange mesh, `towFlames()`, flickering) and a smoke trail. From
  50 km away the vehicle and the launch are too small to see: the missile is what you see coming.
- **Fly-by:** `flyby.wav` (the pass is 1.35 s into the clip; its doppler is baked in, and nothing in the game or the mod adds one: clips are
  played as recorded, no pitch or panning) is always started for a missile that reaches you. It is scheduled on the audio clock
  (`sounds.play(name, { delay, offset })`, 0.15 s ahead, so not a frame late) so that its pass is **heard** (output latency included,
  `sounds.latency()`) at the missile's closest approach to your car, predicted from the two velocities; started part-way in when the flight is
  shorter than that. Its speed is never changed (an earlier version nudged the playback rate to stay in step, which bent the baked-in pitch).
  If the missile goes past, the clip plays to its end. A certain hit cuts it at the moment of contact on the audio clock (`stopIn`), never later
  than 1.34 s; a missile that blows up before reaching you (another vehicle, the ground) also cuts it.
- **Smoothness:** the missile and its flames are moved together by the game's own tick (`setMeshVelocity`; the page only writes their height and
  tilt). The game moves everything, your car and the camera included, 12 times a second, so a missile closing at ~6400 units/s still moves in
  ~530-unit steps near the car; the flames used to be written by the page every frame and lagged the missile on some frames (also fixed for
  the Griefer trollface's rocket flame).
- **Hit:** the Griefer trollface's (`rocket-fx.js`): the car blows up, **one violation** ("Citizen, dodge the missiles!"), back on the track 2.2 s
  later; a near miss shoves it; the missile can destroy the other effects' vehicles (`engine.targets`).
- Afterwards it turns and drives back to where it came from. **Bumping into it** bounces you off (Heavy Traffic's `collide`) and is a violation, one per 2 s
  of contact, like a traffic car. It is itself a target: a Griefer trollface rocket destroys it (no shot if it had not fired yet). It fires at no
  car closer than 1200 and gives up if you sit in front of it. The effect ends once it has driven off and nothing is in the air (90 s at most).
- Model: `chaos/assets/m150.json`, made from the SketchUp OBJ (152,000 triangles; not in the repo) with `tools/m150/bake.py` (Blender). Hull
  and roof (launcher, gun cupola, hatches) are voxel-remeshed and decimated piece by piece with their own budgets; the **running gear is
  generated**: a smooth track band through the measured centres of the model's ~140 track links and wheel discs (rubber rim, sand face,
  hub cap; a toothed sprocket) at the measured sprocket, idler and road-wheel positions (decimated, links and spoked wheels were a tangle
  of spikes). Props are drawn unlit, so a fixed light (above, in front) is **baked into the colours**, shading each triangle by the
  full-detail surface under it (a flat panel gets one even shade). The vehicle is drawn **single-sided** (`game.setPropSingleSided`; the
  bake winds triangles clockwise from outside, Papervision's front side; double-sided, back faces were sorted over front ones). Three
  levels of detail: ~4200 triangles within 2800 units, ~1900 within 12000, ~930 beyond; the missile ~130. Measured cost (60 fps, headless
  Edge) ~4 us a triangle: about +15 ms a frame next to the vehicle (28-35 fps while you are within 2800 of it), ~+7 ms in the middle range.
  `LOD_DIST` in `ambush.js` and the bake's budgets trade detail for speed. The vehicle and the missile are props moved by the game's tick
  (`setMeshVelocity`). No rebuilt SWF is needed.
- Events: `ambush` (`{ phase: "spawn" (distance) | "ready" | "fire" | "hit" | "destroyed" | "near" | "miss" | "leave" (relocate) | "destroyed_vehicle" }`). Tune the
  constants at the top of `ambush.js`.

## First Person

The view jumps into the driver's seat for 30 s: the chase camera is replaced by one at eye height looking along the car's nose, the car itself and
the minimap are hidden, and a photo of a veiny forearm on a steering wheel (`chaos/assets/cockpit.webp`, transparent windshield) covers the lower
55 % of the picture, so only a strip of road shows above the dashboard. The game's own HUD (timer, fuel, violations) stays visible above the dashboard.
(`chaos/effects/first-person.js`.) It needs the patched SWF (`python tools/patch.py`), because the camera and the hiding run inside the game's frame loop:

- **Camera:** `chaosmod.CarPhysics.fpv` (`tools/carphysics.py`, `postCamera`) runs right after the game's own camera code and moves the camera
  `fpvAhead` (20) units ahead of the car's origin and `fpvUp` (70) above it, looking along the render object's forward axis (so it follows the slope's
  pitch and tumbles in a rollover; it doesn't bank), tilted down by `fpvPitch` (0.28, about 16 degrees: a level view puts the horizon behind the dash).
  That axis carries the mesh's scale, so it is normalised first. The effect widens the lens (`Camera3D.zoom` 10 -> 7) and moves the eyes for the bus (120 ahead, 112 up) and the electric SUV.
  The game's chase camera only moves when it is further from the car than its follow distance, so on stop the effect puts it back 200 behind and 200 up.
- **Hidden car:** `CarPhysics.postLOD`, a hook after `RGameClient.LODLoop` (the pass that shows the meshes), turns the player's body, LOD meshes and wheels off
  while `fpv` or `hideCar` is on. `game.setCarVisible()` now sets `hideCar`. It used to scale the car to 0.001, which is **not** usable: the physics reads the
  render object's transform, so a shrunk car accelerated at half rate or less, and the scale write made PV3D rebuild the orientation from Euler angles, which
  could turn the car 180° against its pose (`m_Direction` backwards, so the game inverted left/right after the Griefer trollface wreck).
- **Map and cockpit:** `RGameClient.m_miniMap.visible = false` every frame; the cockpit is an `<img>` in `#stage` (`play.html`), over the game and under the chaos HUD, as
  wide as the player with its dash line at 45 % of the height (`DASH_TOP`). The stream overlay needs nothing.

## Violations

A violation is the game's own "collision" pop-up: the policewoman with the whistle ("Do not hit cars or vans..."). Each one takes a share
off the health bar and adds one to the counter next to her face in the HUD; enough of them end the game ("You are stopped for bad driving").
The original game allowed **3** (health step 40); the patched one allows **6** (`tools/violations.py`: both 40s in
`RGuideWindow.onPauseScreen` become 17, so five hits leave 15 frames of health and the sixth ends the game; the counter is
(100 − health) / 17. The static texts that name the limit are patched too: the HUD's "/ 3", the pop-up's "three vehicles" and the end screen's
"warned N / 3 times"). A parked car or a wall in Pyongyang counts, as it always did (`RCar.SetAction(COLLISION_WALL)`).

What else counts (`chaos/violations.js`, `game.violation(text)` in `chaos/game.js`; effects call `engine.violations.report(kind, text)`):

- **Bumping a Heavy Traffic car** (any contact; one per 2 s of continuous contact): exactly the parked-car violation, no text.
  (Road Rage's cars share the collision code but don't report.)
- **Being hit by an RPG rocket** (a direct hit, not a near miss or a miss or a hit on another vehicle): "Quit fooling around!" The car blows up instead of flipping (see Griefer trollface), so it counts once.
- **Any flip**: "Citizen, you are breaking the car!" (the physics layer's `player.over` going from 0 to above 0, whatever caused it: a
  hard slide, overspeed). Not counted while `isCarOut`. The police PIT's flip is reported by the effect itself as "You cannot escape!" (kept up
  for the 7 s wait: `report(kind, text, messageMs)`) and the flip watcher is muted for it (`muteFlip()`), so it counts once.
- **Being hit by the Ambush's TOW missile**: "Citizen, dodge the missiles!" (same blow-up as the RPG). **Bumping the Ambush's M150** counts like a traffic car.
- **A wheel coming off** (Pot Holes, Chinese import's fuel barrels; `WheelCrash.trigger()`): "Citizen, your wheel fell off!" Pot Holes still adds its +5 s on top. The Griefer trollface wreck's scattered wheels don't add a second one (the RPG hit already counts).
- **Going out of bounds**: "Citizen, stay on the road!" Watched in `violations.js`: `isCarOut` going from false to true is the game putting the car back
  on the track. Resets that effects ask for themselves (wheel-crash respawn, Griefer trollface wreck, UK import flip) go through `game.returnToTrack()`, which
  stamps `game.lastOwnReturn`; an `isCarOut` within 1 s of that stamp is not counted (they have their own violation).

A violation with text takes the share off the health bar through the same handler, but then shows the policewoman's warning with the text
(the collision picture has no text field). Reports are queued and shown at least 1.5 s apart, so two at once both count and both messages are read. A new race clears the queue. Event: `violation`
(`{ kind, text, count }`, `count` = reported in this race). The pop-up ignores a hit while it still shows a recent message, so
`game.violation` clears its `time` counter first.

## Writing an effect

```js
// chaos/effects/my-effect.js
export default {
  id: "my_effect",           // unique
  name: "Shown To Chat",
  duration: 30,              // seconds, 0 = one-shot
  start(ctx) {},             // ctx.bridge, ctx.game, ctx.state (scratch), ctx.remainingMs
  tick(ctx, dtMs) {},        // every animation frame while active (not while paused)
  stop(ctx) {},              // undo what you changed
};
```

Then add it to `chaos/effects/index.js`.

### Finding things to change

- `python tools/dump_abc.py PYracer.swf` writes one text file per class (fields,
  methods, disassembled bytecode) to `dump/PYracer/`. Search there for names.
- In the browser console on `play.html`:
  ```js
  chaos.bridge.inspect("RockRacer::GameCommon.GameClient")   // table of fields + current values
  chaos.bridge.get("RockRacer::GameCommon.GameClient.m_CarList.0.currState.vel.length")
  chaos.bridge.set("RockRacer::GameCommon.GameClient.oil", 1000)
  chaos.bridge.call("RockRacer::GameCommon.GameClient.addOil", [])
  chaos.engine.trigger("fuel_leak")                           // test an effect now
  ```
  Paths are relative to the game root, or start at a class with `Some.Class::`.
  Objects come back as `"@package::Class"`; errors return `null`, and
  `chaos.bridge.lastError` holds the message.
