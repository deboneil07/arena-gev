# God's Eye View — WASM front end

Zero-copy HTML5 Canvas renderer driving the Rust match engine compiled to
WebAssembly.

```
web/
├── index.html         # pitch, HUD and controls
├── app.js             # fixed-step loop + Canvas drawing (Float32Array view)
├── analysis.js        # pure tactical geometry (roles, shape units, triangles)
├── analysis.test.mjs  # Node unit tests for the geometry maths
├── attackLanes.js     # live four-channel tracker (grow, score easing, best-lane pick + handover)
├── attackLanes.test.mjs
├── attackChannels.js  # live run-channel tracker (grow, fade, landing glow)
├── attackChannels.test.mjs
├── heatmap.js         # pure cumulative team heatmap (density grid)
├── heatmap.test.mjs
├── overlays.js        # Canvas drawing for the team overlays
├── overlays.test.mjs  # headless Canvas-harness tests for the draw routines
├── graphs.js          # momentum strip + passing network accumulators
├── graphs.test.mjs
├── networkPhase.js    # passing-network phase sequencer (DEF → MID → FWD → all)
├── networkPhase.test.mjs
├── ballMotion.js      # ball trail + carrier emphasis + possession ring
├── ballMotion.test.mjs
├── effects.js         # layer toggles + shuffle state
├── effects.test.mjs
├── presets.js         # Broadcast / Tactical / Clean layer presets + storage
├── presets.test.mjs
├── variants.js        # persisted render-variant catalog for the Variant lab
├── variants.test.mjs
├── fieldThemes.js     # pitch palettes for the field variants
├── fieldThemes.test.mjs
├── matchIndex.js      # shared match event + roster index (hover names, 3D feed)
├── matchIndex.test.mjs
├── dribbleZone.js     # live dribble-gap triangle (geometry + tracker)
├── dribbleZone.test.mjs
├── intercept.js       # time-to-intercept control grid + loose-ball/press trigger
├── intercept.test.mjs
├── interceptGL.js     # full-resolution WebGL surface (Canvas fallback in overlays.js)
├── teamShape.js       # convex hull, area and defensive-shrink pulse
├── teamShape.test.mjs
├── transitions.js     # renderer-only substitution choreography
├── transitions.test.mjs
├── replay3d/          # 3D highlight replay experiment (see below)
│   ├── PLAN.md        # phase log, decisions and review notes
│   ├── clipStore.js   # 10 Hz ring buffer + windowing + sampler
│   ├── replay3d.js    # sidebar CTA + theatre controller
│   ├── stage.js       # lazy three.js renderer
│   ├── stadium.js     # pitch, goals, stands, crowd
│   ├── players.js     # Mixamo mocap playback + kit recolour
│   ├── mocapPose.js   # seek-safe quaternion sampling + procedural bridge
│   ├── playerActions.js # event → action state machine
│   ├── mixamoClips.js # generated 30 Hz mocap buffers (do not edit)
│   └── director.js    # broadcast camera shots
├── vendor/three/      # vendored three.js r186 (module + core + license)
├── smoke.test.mjs     # boots app.js under a stub DOM (link/id/render checks)
├── smoke_test.cjs     # end-to-end test of the compiled .wasm (Node)
└── README.md
```

## Quick start (one command)

From the crate root:

```bash
./run_web.sh            # builds the wasm + bindings, then serves on :8000
./run_web.sh 9000       # …or a different port
```

Then open **<http://localhost:8000/web/>**.

The script adds the `wasm32` target and `wasm-bindgen-cli` if missing, compiles
the JS bindings into `web/pkg/`, copies the bundled fixtures into `web/matches/`,
generates `web/matches.json`, and starts a static server.

### Manual steps (if you prefer)

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli

cargo build --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir pkg \
  target/wasm32-unknown-unknown/release/match_engine.wasm

python -m http.server 8000     # then visit http://localhost:8000/web/
```

> Browsers refuse ES modules and `fetch()` over `file://`, so you must serve the
> crate root with a static server — opening `index.html` directly will not work.

## Browsing matches

The match panel lists every Opta F24 match bundled in `data/`. Click one to
load it and watch the simulation. The list is generated at build time into
`web/matches.json` by `cargo run --release --example gen_manifest`; the XML
files themselves are copied into `web/matches/` so the browser can fetch them.

## Loading a different XML file

Three ways, in order of convenience:

1. **`?xml=` query parameter** — put the file anywhere under the served root and
   address it:
   `http://localhost:8000/web/?xml=my_match.xml`
2. **”XML path” box** — type a path relative to `web/` and press **Load path**
   (e.g. `my_match.xml`, or `matches/OTHER.xml`).
3. **”Load XML” button** — pick any local `.xml` file with the OS file dialog
   (works without copying it into the served folder).

The controls also give you **Pause/Play**, **Restart**, a **0.25×–8× speed**
slider, and **Freeze frame**: the current bodies, pass lanes and vision cone stay as dashed
ghosts while live play continues, so you can compare the shape before and after
a change. Once the match has changed hands, the previous possession is drawn
as an extra faint ghost underneath; the ◀/▶ buttons step back through up to
four recent possessions. **Export frame** downloads the current pitch view with a burned-in
legend and match clock as a PNG. The HUD shows match time, FPS, entity count and ball altitude, plus a
team pill naming the side currently being analysed and its formation.

## Live event feed & splash

A right-hand **sidebar** shows the last 8 events (time · type, colour-coded by
team). **Goals, cards, fouls, corners, offsides and substitutions** also
trigger a large centre splash. The HUD carries a **scoreboard**, a
**possession bar** and ball altitude; both **goal nets** are rendered.
**⏪/⏩ 5 min** buttons seek through the match for analysis.

All of it reads straight from the engine via the bridge:

```js
engine.get_event_seq();            // changes when a new event fires
engine.get_recent_event_count();   // newest is index count-1
engine.get_recent_event_label(i);  // "Goal", "Card", …
engine.get_recent_event_notable(i);
engine.get_score_home();           // scoreboard
engine.get_score_away();
engine.get_possession_home();      // 0..1 possession bar
engine.get_player_role(i);         // 0 unknown, 1 GK, 2 DEF, 3 MID, 4 FWD
engine.get_possession_team();      // 0 home, 1 away, -1 neutral
engine.seek_to(300);               // jump to 05:00 (rebuilds + fast-forwards)
```

## 3D highlight replay (experiment)

The **3D Replay** card sits in the sidebar's Highlights stack (above the 2D
highlight canvas), so it never covers the pitch. When a notable event fires,
the card shows `REC` while a short window is captured, then flips to `READY`;
clicking it opens a full-screen theatre. The live 2D GEV keeps running behind
the overlay, and `Escape` returns to it.

- **Window** — 15 s before and 15 s after the event (30 s sequence by default),
  captured from the same 10 Hz snapshot the 2D pitch draws. Nothing is
  re-simulated and the engine is never seeked for a replay. A corner followed by
  a goal inside the window becomes one clip with the goal as its headline.
- **Playback** — opens at the start of the window at **0.5×** (0.25× / 1×
  selectable). Scrubber, play/pause, `Space`, `←`/`→` (±2 s), `Escape` to close.
- **Camera** — Auto glides through high broadcast positions: a top-of-stadium
  wide, a high broadcast follow, an elevated close-up and a behind-goal net cam
  for shots/goals, then back to broadcast. Shot changes blend over ~1 s with a
  fly-over lift instead of hard cuts; scrubbing snaps. Manual `Broadcast`,
  `Wide`, `Follow`, `Close`, `Goal` and `Tactical` chips override the director.
  A beaten net ripples the goal cam, scaled by the stadium energy.
- **Players** — 19-bone humanoids with team shirt/shorts/socks, GK variants,
  back numbers redrawn on substitutions and a soft blob shadow per player.
  Motion is retargeted Mixamo soccer mocap from the extended 67-file pack (51
  baked clips): idle variants, directional locomotion (backpedal, side-shuffle,
  diagonal runs, striker runs), side-foot/driven/chipped passes, strikes,
  jumping headers, slide tackles, trips, downed holds, get-ups, dribble
  touches, skill stalls, throw-ins, receives, volleys, keeper dives/catches/
  blocks/scoops/misses/distribution/placing. Same-name clips shuffle
  deterministically per player (the base clip owns hash < 0.62, so legacy
  behaviour is preserved); a group never serves another semantic (a header
  variant never plays a pass). Locomotion follows the measured speed and
  direction; one-shots are blended from the event and sampled from absolute
  clip time, so 0.5× playback and scrubbing stay correct. The raw FBX files
  are a local build input and are not committed; the baker lives in
  `match_engine/tools/bake-mixamo` (`--append` freezes the base clips).
- **Stadium** — procedural night bowl: worn mown pitch with metric markings,
  corner flags, goals and nets, LED boards, three tiers, roofs with light
  strips, floodlights with glow sprites, stars, jumbotron with fixture/score/
  match clock, dugouts, tunnel and pitch-side cameras. The crowd is four
  instanced layers sharing one placement set: bodies (bob/sway/wave), heads
  (independent nod), arms (energy-gated waves) and handheld banners (raised,
  waved, then lowered periodically) — plus tifo, flags and confetti, all
  driven by one energy scalar.
- **Analysis in 3D** — the theatre projects the same analytical stack onto
  the pitch: heatmap (match-so-far snapshot), passing network (the same
  match / possession spine from the analysis log), offside line (informative-only rule), carrier &
  shape, pass lanes, run channels and the role-shaped vision cone/field,
  drawn by the same 2D routines onto a ground canvas with the same
  variants. Side panel: layer toggles with shift-click solo, shuffle, the
  Broadcast/Tactical/Clean/All presets, a layer-style lab, readout, live
  minimap, momentum strip, event feed and the full team/player analysis
  panel (follows the replay clock; seeking stays inside the clip window).
- **Post FX** — High (bloom + broadcast grade/vignette/grain), Medium
  (grade only) and Low (direct render) tiers with a vendored composer; any
  failure falls back to direct rendering. Reduced-motion freezes the grain
  and the camera transitions.

Three.js r186 is vendored under `web/vendor/three/` (`three.module.min.js`
imports `three.core.js`, plus the post-processing addons), so the page works
offline with the same `python -m http.server`; the stage is imported lazily
only when the theatre is opened. Pausing the match freezes the sim clock, so
a 2.5 s watchdog flushes a partial clip instead of leaving the card on `REC`
forever. Seeks and match loads reset the recorder and close a stale theatre.

Files: `replay3d/clipStore.js` (ring buffer + sampler, DOM-free),
`replay3d/replay3d.js` (card/theatre controller), `replay3d/stage.js`
(renderer + post pipeline), `replay3d/stadium.js`, `replay3d/players.js`,
`replay3d/mocapPose.js` (seek-safe quaternion sampler),
`replay3d/playerActions.js` (event → action state machine with variants),
`replay3d/analysis3d.js` (ground-projected analysis layers),
`replay3d/playerClips.js` (procedural fallback/celebrations),
`replay3d/mixamoClips.js` + `mixamoTiming.js` (generated mocap data,
timings and variant groups), `replay3d/director.js`. Tests:
`node --test web/replay3d/*.test.mjs`. `window.__gev.replayRecorder` and
`window.__gev.replay3d` expose read-only debug handles (including the last
analysis layer error).

## Team analysis overlays

Most overlays **follow possession**: one team is shown at a time (the side in
possession). The layer waits for 0.35 s of stable possession and then
crossfades over 0.18 s, so turnovers never cause the whole analysis to
flicker. **Team shape** is the deliberate exception: both convex hulls are
visible together because the layer compares the two blocks. Every analytical
layer is on by default and can be switched off independently from the effects
bar above the pitch.

Player markers keep the two-team read at a glance: outfielders are circles,
goalkeepers are upward triangles in the same team colour, and the shape
follows the keeper through the carrier state and frozen-frame ghosts.

- **Shape (triangle)** — three unit segments traced through the current
  defenders, midfielders and forwards (the GK is excluded), plus a translucent
  triangle joining the three unit centroids. DEF / MID / ATT are colour-coded
  and labelled at the end of each segment. A unit with one player shows a dot
  instead of a line; the triangle only appears when all three units exist.
- **Intercept field** — a time-to-intercept control surface computed from the
  ball's position and velocity plus every outfielder's position and current
  velocity vector. When WebGL is available the CPU scores only the trigger,
  team times and arrival tags (a `grid: false` frame, ~0.02 ms), and a
  fragment shader (`interceptGL.js`) evaluates the same arrival model per
  pixel at half pitch size, upscaled smoothly into a liquid blue/pink cloud.
  The shader compares the ball's rolling arrival time — continuous across
  the pitch, with friction, a lateral smear and pseudo-pace past the stop
  point or behind the ball — against each team's quickest stop-to-stop
  arrival; the team that wins the race tints the pixel and the two shares
  blend blue→pink across contested space. Intensity rises where the ball
  will arrive soon and one side wins clearly; there are no contour lines on
  the WebGL path. Browsers without WebGL keep the Canvas fallback: a 1.25 m
  (84×55) raster plus a smoothed control contour.
  The layer idles at a quiet 34 % wash whenever its toggle is on; it fades to
  full automatically for a loose ball in midfield (nobody within 1.6 m, ball
  0.8–12 m/s) or when a side without possession pushes at least three
  outfielders into an 18 m ring around a ball already in their attacking half.
  The quickest two interceptors per team get their arrival time tagged on the
  pitch. **Hold field** beside the toggle pins the surface at full strength
  for manual heavy analysis.
- **Team shape** — the convex hull of each side's ten outfield players (GK
  excluded). The layer is contextual: the **defending** block is drawn at full
  gradient strength with its m² area label, while the side in possession is a
  32 % ghost so the two blocks can still be related; without possession
  (loose ball) both sit at 55 %. This keeps the compactness read on the team
  that matters and lets a quick counter work naturally — the side being
  countered is the defending hull, already primary. Fill and outline are
  gradients in the team ramp, and the polygon's rule-of-shape area is printed
  at its centroid in square metres. An area baseline is kept over a 2.5 s
  window; while that team is defending, a 14 % loss inside the window (minimum
  60 m² baseline) triggers a 2.3 Hz pulse: a wider, brighter outline with a
  soft white core, decaying over roughly a second with a short cooldown so a
  sustained collapse reads as one transition. The layer compares the two
  shapes, so unlike the possession-following overlays it never crossfades
  away.
- **Passing network** — one pass spine in the possession team's colour
  (home blue, away pink; the keeper is excluded). The outfield players are
  ordered by live attacking depth — 2 m buckets keep a back line together —
  and only consecutive players are connected, so four players read a—b—c—d
  rather than a fully connected clique. Dynamic bands still follow live shape,
  not just the teamsheet: a midfielder who pushes beyond the forward line
  joins the attack band, and dropping deep returns him to the midfield — and
  eventually the defence — band, with hysteresis so shirts never flap. The
  phase loop spotlights the spine from the back: DEF, then MID, then FWD
  (wingers included), then the whole team; a cross-band connector follows its
  deeper endpoint's unit so the chain lights from the back line forward. Only
  passes between the two consecutive players thicken and brighten that link;
  a ball between non-adjacent players leaves it exactly as it was. Links step
  up a per-unit pass ladder (DEF 1/4/10/22, MID 1/3/8/18, ATT 1/2/5/12) as
  the pair keeps combining. The **Match spine** variant in the lab weighs the
  spine with match-long counts; **Possession spine** weighs the same chain
  from the current possession only and clears the window on a turnover. Link
  weight decays with a three-minute time constant: a pair that stops
  combining thins back toward the baseline, while a fresh pass refreshes the
  timestamp and thickens it again. Formation changes reorder the spine live:
  new links fade in, links cut by a reorder fade out, and surviving links
  ease toward their new tier.
- **Live heatmap** — a cumulative density map of the followed team's
  positions from load/seek onward, sampled every 0.25 s of match time. Home
  uses a warm ramp, away a cool ramp; the soft wash is confined to the pitch
  and resets on load, restart and seek so it always describes the current
  position. The **Player** picker beside the Heatmap toggle (or clicking a
  body on the pitch) isolates one player's map instead; click him again or
  pick Team heat to return to the team wash. The minimap's player-heat card
  follows the same focused player.
- **Momentum strip** — sidebar canvas: cumulative model-estimate threat per
  team with goal/shot/card ticks.
- **Pass lanes** — four 17 m horizontal channels on the opposition half,
  drawn only for the team in possession once the carrier is past halfway. Only
  the single best-conversion lane burns bright — glowing centre line, glowing
  outline and area wash, all in the team's colour; the score fuses carrier
  momentum with the best viable pass into the band (defender corridor
  clearance, receiver control, xT gain, pressure), so the max is the most
  dangerous lane. The other bands stay tracked but dim to barely visible. When
  the best lane changes, the highlight rolls over — the old lane's glow rolls
  down while the new lane's rolls out — instead of jumping. Lanes grow from
  halfway and **hold for 2.4 s (adjustable with the Lane memory slider)** after
  possession changes, then fade as ghosts, so a pass or turnover reads as a
  handover rather than a vanish. The default **Corridor** variant marks the best
  receiving shirt and its completion probability at the end of the best lane;
  hovering that chip previews the receiver and click opens the receiver's player
  analysis; the chip follows the live player. No travelling dots or beads:
  the lane itself carries the probability.
- **Run channels** — live 6–12 m forward runs the attackers should make
  during a progression. Each candidate is scored from the situation, not just
  distance: xT gain, the time gained on the nearest defender, the gap between
  the nearest defenders at the landing point, the approach angle to goal and
  the clearance of the service lane, with formation congestion and counter
  context folded in. Only the **most** and **next-most** impactful run are
  shown — the best burns bright, the second is clearly dimmer — so the eye
  reads a priority, not a swarm. The effect is disabled at the final-third
  edge (ball past 35 m attacking depth); runners already inside the penalty
  box get no channel because there is no run left to draw. A runner at the box
  edge either targets a real gap (a landing gap of 5 m or more) or bends his
  route to find one, and a blocked gap is scored down rather than drawn
  through a defender. The default **Team arrows** variant also restores the
  original bright landing lane for each of the two runs — the full horizontal
  attacking channel with the same glowing outline + area wash as the best pass
  lane. The best run's lane burns at full strength; the second run's lane is
  clearly dimmer. The selector still disables the layer at the final-third
  edge and excludes runners already in the box. Other variants keep the
  legacy arrows, arrow-free lanes, landing blobs, player trails or a thin
  trace.
- **Vision** — two layers for the carrier, both sized by **role**, not by a
  random draw. The near layer is the familiar cone and blind circle
  (GK 26 m / 80°, DEF 24 m / 70°, MID 22 m / 62°, FWD 20 m / 54°). The long
  layer is a raycast field: GK 58 m, DEF 44 m, MID 36 m, FWD 30 m. Opponents
  block the sightline; a keeper is additionally screened by his own
  defenders. The near cone and the long field share an angular falloff:
  brightness peaks at the facing direction and fades toward the rim. The rate
  is role-shaped — the keeper keeps a high rim value (a floodlight, near
  all-round awareness), each line forward steepens it, and a forward reads as
  a tight torch. Distance falloff and the crisp raycast shadows stay on top.
  Teammates with a clear sightline are joined in teal; the rest are dotted
  red. The cone faces the best available pass (not the ball at the carrier's
  feet). The default **Soft wedge** skin drops the teammate lines and the
  long-field shadows; **Spotlight**, **Minimal outline** and **Classic** remain
  selectable in the Variant lab.
- **Player heat** — the analysis minimap sometimes shows a randomly chosen
  player's cumulative heat (rotates every 45 s, resets with the followed team).
- **Scripted sequences** — goal mob, save puff, woodwork ping, card/penalty
  banners; all renderer ghosts, all seek-safe.

The passing network is anchored to the live player positions and starts for the
team in possession on the first frame of the turnover. It never waits for a
pass: the outfield players are ordered by live attacking depth and the whole
spine is on screen from that first frame. Consecutive players are linked even
before they combine; the link thickens and brightens only when those two exact
players pass to each other. A DEF → MID connector exists because the chain
crosses the line, but a ball between two non-adjacent players creates nothing
and leaves every link exactly as it was. The phase loop spotlights the spine's
DEF links, then MID, then FWD, then the whole chain, and keeps looping until
possession is lost. A sustained interception clears the retained sequence
immediately (the layer hides as soon as possession is lost). The default
**Match spine** mode weighs the links with match-long cumulative pass counts
(absolute count steps the per-unit ladder, not a relative ranking).
**Possession spine** keeps the same chain but weighs it from the current
possession only, and the window empties on a turnover.

The offside line is a reference, not a fixture: it is shown only while it says
something. It hides when the back line is camped within 15 m of the goal it
defends (the line sits on the box, with no space behind it), when the line
merely repeats the ball position (the ball is beyond the second-last defender),
and when no attacker is within 18 m of it. Set pieces hide it too, and a 0.5 s
dwell keeps a drifting line from strobing. On appear it unfolds from the
centre spot — expanding vertically in both directions while racing from the
centre line to the back line in well under a second — then tracks live. On
hide it folds back to a point wherever it stands while fading out.

### Effect toggles & shuffle

The effects bar above the pitch controls each analytical layer independently:
**Heatmap**, **Passing network**, **Offside line**, **Carrier & shape** (carrier
ring, threat label, press ring and defensive hull), **Intercept field**,
**Team shape**, **Pass lanes**, **Run channels**, **Vision cone** and
**Dribble zone**. The app starts on the **Tactical** preset; **All** turns
every layer on. **Hold field** is not a layer of its own: it pins the
intercept surface at full strength while its layer toggle is on.

Two **Motion** toggles sit at the end of the same bar and are independent of
the analysis stack:

- **Ball trail** — a short white streak behind a moving ball (roughly 0.4 s of
  travel). It is tapered from a transparent tail to a soft white head, drawn as
  midpoint quadratics through the real trajectory, with both ramps easing out
  of zero so the tail melts away instead of ending in a blunt dot; suppressed
  below walking pace and while paused. A teleport (kickoff re-spot, seek)
  starts a fresh history instead of drawing a phantom line across the pitch.
  The lab offers a team-colour variant (blue/pink by the carrier's team);
  white stays the default.
- **Carrier grow** — the marker of the player at the ball eases from 5 px to
  9 px radius and the previous carrier eases back. The change follows the ball
  itself, so it works for either team and hands over on a turnover. A white/pink
  possession ring spins around the grown marker; it rides the same eased radius
  (so it widens with the body), fades out with the old carrier and fades in with
  the new one. The **Comet gradient** skin (default) blends the two colours
  around one continuous band; **Counter-spin duo** in the Variant lab runs a
  white arc and a pink arc in opposite directions. Under
  `prefers-reduced-motion` the trail is omitted, the radius change snaps and the
  ring holds a fixed angle.

Both motion toggles stay on screen during **Shuffle effects** (which rotates
only the analytical layers) and ride along with the Broadcast, Tactical and All
presets; Clean turns them off with everything else.

**Shift-click** any layer to solo it; shift-click again restores every layer. Preset and variant choices are both stored in `localStorage`.
The **Lane memory** slider under the pitch controls how long pass lanes linger
after possession changes. **Network memory** controls the passing-network
decay constant; shorter values thin old links faster.

The **Presets** control switches coherent layer sets: **Broadcast** (heatmap,
carrier shape, offside), **Tactical** (the full spatial stack), **Clean** (no
overlays) and **All**. The passing network's Match spine / Possession spine
choice now lives in the Variant lab rather than a separate button. Hiding a layer only skips its draw call: the samplers and trackers
keep running, so switching it back on resumes the live state instead of
resetting it. Toggle choices persist across seeks, restarts and match loads.

**🔀 Shuffle effects** shows exactly one enabled analytical layer at a time and advances
every 4 seconds, wrapping through the enabled set. The current layer's button
is highlighted. Turning Shuffle off restores the normal view for every enabled
toggle. Disabling the layer currently on screen moves Shuffle to the next
enabled layer; if no layers are enabled, Shuffle shows nothing. The two
**Motion** layers are deliberately outside the rotation and stay visible for
every shuffle frame.

### Variant lab

The **Lab** button (or `?lab=1` in the URL) opens the Variant lab. The lab swaps renderings without touching
the analysis maths. Vision cone has classic, soft-wedge, spotlight and outline
skins. Pass lanes has classic, corridor-target and ghost-trail
versions; Corridor draws the receiving shirt and completion probability at the
best lane end. Run channels has team arrows (default), legacy arrows,
arrow-free lanes, landing blobs, player trails and a thin trace. Ball trail
has white (default) and team-colour variants. Heatmap has raster and hex-bin
outputs; field has classic, broadcast and night palettes; analysis has a
minimal carrier-and-hull mode; the possession ring can be the blended **Comet
gradient** (default) or the counter-spinning **Duo** arcs. The recommended
defaults are soft-wedge, corridor, team arrows, white trail and comet.
Selections are stored in `localStorage`, and **Reset to recommended** restores
them.

Set-piece robustness: a corner holds the ball at the flag while the box fills.
If the feed includes a delivery pass, that cross is used; if the synthetic feed
omits it, the engine stages a plausible delivery itself. Goalkeepers are never
selected as corner/free-kick/throw-in takers and are leashed to their own goal.
Duplicate "player on" rows in synthetic feeds are ignored so two bodies can
never share one identity (which used to tear the goalkeeper's anchor apart).

The pure geometry and accumulators (`analysis.js`, `heatmap.js`, `graphs.js`)
plus the 3D clip store are DOM-free and covered by Node tests:

```bash
node --test web/*.test.mjs web/replay3d/*.test.mjs
```

## Dribble zone

The **Dribble zone** effect draws one live triangle: the ball carrier plus the
two opposition players either side of the largest gap ahead of him. It shows
only on the attacking half — the carrier must be past halfway for the zone to
exist — and only for the team in possession. Geometry (`dribbleZone.js`) picks
the widest pair among nearby opponents ahead of the carrier or closing him
down, and requires a minimum gap and area so slivers never draw. Vertices snap
straight to the live bodies every frame; only the defender pair is held back
until a challenger opens a clearly wider gap, so the triangle never flaps.
When the zone stops qualifying — the ball is lost, or the carrier retreats
into his own half — the held three players stay tracked while the triangle
dims out, and a turnover fades the old triangle in its old team colour before
the new attacker is adopted. The draw originates at the carrier: the area wash
starts at his vertex and dissolves toward the defender line, and his vertex
marker is larger than the two defender markers. Every vertex keeps its own
team's primary colour — the dribbler in his blue/pink, each defender in theirs
— and the dashed carrier-to-defender edges blend between the two endpoint
colours. The three player markers themselves also leave the default grey for
their team primary while the triangle is live, with a soft outer ring, so the
zone's cast reads instantly. The boundary is deliberately quiet — low-opacity
glow and core, no shadow bloom — so the zone reads as context rather than a
pitch marking.

Hover labels and the 3D theatre's feed read player names and events from
`matchIndex.js`, built once per match from `engine.get_analysis_json()`
(a schema-v1 log of every event plus both rosters). Any match file dropped
into `match_engine/data/` is picked up by `examples/gen_manifest.rs` and works
with the same pipeline — there are no match-specific constants. Names come
from the event rows; roster players the feed never names (bench players in
Opta F24 often arrive anonymous) are labelled by shirt — never by the raw
feed id.

### View controls

**Zoom** (slider; ctrl/cmd + wheel also zooms), drag-to-pan on the pitch and
**Reset view**. The transform is a single canvas matrix — identity at rest,
so hit tests and export coordinates stay honest. Plain wheel still scrolls
the page; touch keeps vertical page scrolling (`touch-action: pan-y`).
Seeking while paused updates the HUD clock and score immediately rather than
waiting for playback to resume.

`window.__gev` exposes read-only handles (`engine`, `players`, `index`,
`view`, `toScreen`, `seekTo`) for console debugging and automated
checks.

## Off-ball movement, phases & substitutions

The macro formation engine owns each player's anchor. The utility brain adds
the details that make the other ten players look like footballers rather than
escorts:

- **Duties** — every outfielder is classified from the lineup and template as
  a centre-back, full-back, holder, central midfielder, No.10, winger or
  striker. The duty travels with the agent through substitutions and drives
  press bias, marking fit and shape. Bench players arrive as category 5 in the
  feed, so a substitute inherits the outgoing player's role and duty; he fills
  the slot's line instead of becoming an unknown forward.
- **Phases** — a hysteretic team state machine (build-up, progression, final
  third; high press, mid-block, low block; attacking/defensive transition)
  scales tempo, zone size and line height. It needs a short dwell before it
  changes, so the block does not flicker.
- **One-to-one marks** — the defending team solves a role-weighted assignment
  each tick. Each opponent is picked up by at most one marker; the presser and
  cover are excluded because the ball already occupies them; unassigned
  players hold shape instead of converging on the nearest shirt.
- **Shared event lookahead** — every player, tracked or not, reads the same
  block: this team's next ball event, the opponent's next event, and the
  landing point when that next beat is a pass. A later cross can never shadow
  an earlier shot or tackle. A player starts moving when his own travel time
  says he must in order to arrive with a settling cushion. Strikers attack the
  box, the No.10 and midfield shift across into the support pocket, the holder
  screens for the second ball, wingers attack the far post, and defenders
  shuffle laterally. The macro block owns every defender's and midfielder's
  line height, so a cue never dissolves the back line or the visible midfield
  banks; only forwards may attack a new depth. Event-bound actors stay exempt
  so the feed's logged spot remains authoritative.
- **Substitutions** — the engine swaps identity in place on the `On` event.
  `transitions.js` watches the `(team, shirt)` buffer for that swap and draws a
  renderer-only walk-off to the pavilion and a walk-on from it. The live body
  is hidden only while its incoming ghost is moving; overlays filter it out.
  Engine positions, event ownership and the 23×6 buffer are untouched.

## Player individuality & zone discipline

Every player carries deterministic attributes (pace, aggression, workrate,
flair, positioning, determination, composure, stamina) hashed from their id,
plus a coarse role (GK/DF/MF/FW). These drive sprint speed, how eagerly each
individual presses/supports, how tightly they hold their zone (defenders stay
home, forwards push high) and how much they fidget. Set pieces reshape both
teams: corners flood the box, throw-ins/free kicks send only the taker to the
ball while everyone else holds shape.

## Buffer contract

`get_render_buffer_ptr()` returns a pointer to `23 × 6 = 138` `f32`s in WASM
linear memory:

| index | field |
|---|---|
| 0 | x (metres) |
| 1 | y (metres) |
| 2 | z / altitude (metres) |
| 3 | heading (radians) |
| 4 | team index (0 home, 1 away, 2 ball) |
| 5 | shirt number |

Slots `0..get_player_count()-1` are players; the ball is always pinned to the
final slot (`22`). `app.js` creates a new
`Float32Array(wasm.memory.buffer, ptr, 138)` **every frame** because the WASM
heap can grow during `tick()` and detach older views.

## Test the wasm and overlays without a browser

```bash
node --test web/*.test.mjs web/replay3d/*.test.mjs

wasm-bindgen --target nodejs --out-dir pkg-node \
  target/wasm32-unknown-unknown/release/match_engine.wasm
node web/smoke_test.cjs
```
