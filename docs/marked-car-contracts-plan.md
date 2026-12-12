# Marked-car contracts implementation plan

Status: implemented. See [marked-car-contracts.md](marked-car-contracts.md) for behavior, controls, and verification. The design below records the scope and implementation decisions, building on [damageable cars](damageable-cars.md).

## Goal

Give car damage a short, repeatable objective: accept a contract, find one marked existing car, and destroy it before time expires. Reuse the city's cars, collision physics, permanent destruction, map, and HTML overlays. No new 3D assets, weapons, explosions, or vehicle AI are needed.

The first version targets parked cars. Moving targets can follow later: the traffic pool currently relocates healthy offscreen cars, which would require extra rules to make a pursuit fair.

## Player experience and initial tuning

1. While driving a surviving damageable car, press **Start contract** in a small HUD panel. There is one active contract per saved world/session, shared by both local players.
2. Select one eligible parked car roughly 60-300 metres from the initiating player. Revalidate it at acceptance and start a **90-second** countdown only after selection succeeds.
3. Show a marker over the target, a directional indicator when it is offscreen, and a pin on the existing minimap/full map. The contract panel shows the target's body type, current/max HP, distance, and remaining time.
4. Destroy that logical car before the deadline. Display **Contract complete**, award **100 points plus one point per whole second remaining**, and save the cumulative score and completed-contract count. There is no currency or upgrade shop in this version.
5. On timeout, display **Time expired** and award nothing. On cancellation, display **Contract cancelled**. Success, timeout, and cancellation all leave existing damage and destruction intact. Show a **Next contract** button; never start another automatically.

Keep the radius, duration, and score constants together for playtesting. The target's existing health is authoritative: ordinary cars have 100 max HP, police 300, and pickups/electric trucks 200 before a player-entry bonus. Contracts do not heal targets or change their health multipliers.

## Gameplay rules

- Target only a live, currently materialized street-parking car at ground level. Exclude garages/decks, non-car vehicle classes, cars already transferred/owned by a player, mounted cars, and cars that already received the player health bonus. Use the existing `street`, `deck`, ID, ownership, and health information; do not search all parking spots every frame.
- Choose randomly from eligible nearby candidates, avoiding the previous target when another is available. If none qualifies, say **No nearby targets - drive to another street**. Do not create replacement cars or begin an impossible timer.
- Completion means the selected `carId` reaches zero HP while the contract is active and before its deadline. Disappearance from rendering, taking the car, or unloading a parking cell is not completion.
- Any destruction of that target counts, including chain reactions, traffic collisions, and either local player's impact. This deliberately avoids adding damage attribution or changing existing physics in the first version.
- Identity follows the target if it is pushed, taken, parked elsewhere, wrecked, or towed. Entering it still grants the ordinary one-time 10x player health bonus; entering does not complete or cancel the objective. Show its updated maximum HP.
- If the player's car dies, the contract continues. The player can enter another surviving car and keep trying. Other cars' destruction never awards this contract's points.
- Use elapsed real time from a monotonic clock, not simulation time or frame count. Opening the map, switching travel mode, or backgrounding the tab does not pause the countdown. At the exact deadline, timeout wins; check the clock inside the damage-event handler as well as the regular update.
- Explicit teleport and ordinary Reset Game cancel the active contract before moving/resetting the player. They neither restore cars nor erase accumulated contract results. Ordinary driving, walking, entry/exit, and towing do not cancel it.
- Page reload, quality changes that reload the page, and app teardown cancel an unfinished attempt without reward. Only finished results persist in this initial version. Refreshing cannot refill its timer or restore the target's HP.
- In split screen, show the same objective and timer in both views, with each view's own direction/distance. Either player can complete it, but award the shared score only once. Joining/leaving player two does not replace the target.

## Repository fit and implementation

### 1. Small contract state machine

Add `Web/js/car-contracts.js`, without DOM or Three.js dependencies. Inject a monotonic clock and a progress writer, as `car-damage.js` does. Keep one state: `idle`, `active`, `succeeded`, `failed`, or `cancelled`.

An active record holds a unique attempt ID, target `carId`, display description, last known world position, start time, and deadline. Expose operations such as `start(candidate)`, `onHealthChanged(id, hp)`, `tick()`, and `cancel(reason)`, plus a read-only view for the HUD. Terminal transitions are idempotent: repeated damage notifications, render updates, or simultaneous local-player hits cannot issue another reward. Starting the next attempt explicitly replaces the terminal record.

Subscribe once to the existing `carDamage.subscribe((id, hp, obj) => ...)` API. It reports logical death before deferred mesh/collider cleanup, so completion must not depend on a renderer object still existing. Do not introduce a second damage system, alter damage amounts, or scan the destruction ledger every frame.

### 2. Candidate query and target tracking

Add a bounded candidate query to `buildParkedCars` in `Web/js/parked-cars.js`. The current public API exposes nearest-car selection and colliders but not the eligible-candidate list; expose this deliberately rather than having the HUD inspect rendering internals. Query only active parking records when the player requests a contract, apply distance and eligibility filters, and return stable IDs with descriptions and positions.

For the single active target, maintain a lightweight ID-to-current-representation lookup using car binding/transfer events. A small optional observer in `car-damage.js` can notify the target tracker when `bind` attaches that ID to another representation; it must not grant health or ownership. Normalize parked `x/z/g/y`, controller `position`, and tow `group.position` in an adapter outside the pure state machine.

Keep the last known position when the parked representation unloads. Unloading never counts as death, and the marker must not follow a reused object whose ID has changed. Reacquire the same ID when its parking cell streams back in or it transfers to another subsystem. Do not pin an entire parking cell in memory, respawn a target, or maintain a second whole-city car registry. If a parked record's position changes before it unloads, retain its last position through the existing car-location/streaming lifecycle.

### 3. Lightweight HUD and map integration

Add `Web/js/car-contract-ui.js` and scoped rules in `Web/css/style.css`, with the entry button integrated into the existing UI in `Web/index.html`/`main.js`.

- Use a compact objective card and one projected HTML target marker per viewport. Reuse the projection/viewport pattern from `car-health-ui.js`, without making the two-second damage-bar timer control the contract marker.
- Add a clamped screen-edge arrow when the target is outside the view, handling positions behind the camera correctly. Include distance and the word **Target**, so color alone is never the identifier. This is a direction indicator, not a new route planner.
- Draw one simple target pin in `city-map.js` on the existing canvas maps, independent of the user's GPS waypoint/search. Do not overwrite or clear their manually selected route.
- Keep HUD actions usable by mouse, keyboard focus/Enter, and touch. Use existing input conventions when mapping gamepad actions; do not take over driving/entry bindings. Decorative overlays must not intercept game input.
- Update text only when displayed values change. Announce start and result once through an accessible status element, not every countdown tick. Keep the card clear of speed, health, and entry controls on narrow and split-screen layouts.

### 4. Lifecycle and saved results

In `main.js`, construct the contract state after cars and saved car state are ready. Connect start/cancel actions, the damage subscription, per-frame clock/target updates, both viewports, and the map marker. Keep the target resolver separate from UI presentation.

Save a small versioned `contractProgress` record through the existing `load`/`save` wrappers: completed count, total score, and best completion time. Update it on successful completion; validate older/corrupt values and follow the car-state pattern for storage failure notices and retry. Keep failed writes pending in memory, without awarding again when a write is retried. An active attempt is intentionally not restored from storage.

Before a completion result is saved, flush the car destruction state. If either write fails, keep the in-memory outcome and report that progress could not be saved. Do not claim atomic persistence across the two browser-storage records: a crash between writes may lose the reward, but must not intentionally save a reward ahead of the target's permanent destruction.

At teardown, unsubscribe, remove the UI and map marker, and cancel the active record. Development hot reload must not accumulate handlers or duplicate rewards; cancelling an unfinished attempt on rebuild is acceptable. Do not change the existing permanent-car-destruction save schema just to store contracts.

## Implementation order

1. Implement the pure state machine, injected clock, score calculation, progress validation, and focused tests.
2. Add the parked-candidate query and single-target resolver; wire the existing damage subscription. Verify real target destruction completes exactly once before adding UI.
3. Add the HUD card, projected marker, directional indicator, map pin, and result actions. Wire cancellation and split-screen behavior.
4. Add isolated browser checks, then playtest target reachability, 90-second pacing, and HUD placement on the phone/slow graphics tiers. Tune constants rather than adding further systems.

## Acceptance checks

- Starting selects an eligible existing car in range and never changes its HP, identity, model, or source population. No candidates produces a useful message and no active timer.
- A non-target destruction, stream unload, entry, or tow action cannot complete the objective. The target's logical death before the deadline completes once, including death during a chain reaction or simultaneous two-player impacts.
- Test death just before, exactly at, and after the deadline with an injected clock. A long/backgrounded frame cannot award a late completion; zero time remaining gives no completion reward.
- Push, take, leave, tow, unload/reload, and destroy the same target. Its marker follows its identity, including the 10x entry-health change, and never jumps to another car that reuses the old controller/render slot.
- Losing the player's car permits continued play on foot/another car. Teleport, reset, page reload, and app teardown cancel without resurrecting any car or awarding points.
- Completed score persists across reloads. Duplicate notifications and save retries do not duplicate points. Missing/corrupt saves and simulated storage failures do not break free roam.
- Both split-screen viewports point to the same target; either player can finish, and joining/leaving does not duplicate UI/listeners. The marker behaves correctly behind the camera and offscreen, and the map pin leaves GPS/search untouched.
- Repeated start/cancel/complete cycles keep DOM nodes and subscriptions bounded. Run the existing car-damage and graphics-tier regressions plus the car lifecycle browser suites; add no new shader variants, per-car draw calls, or per-frame whole-city scans.

## Deliberately deferred

Moving traffic pursuits, multiple simultaneous targets, mission-giver characters, narrative scenes, cash/shops, repair rewards, player-versus-player contracts, online leaderboards, damage attribution, and restoring unfinished contracts after a browser restart. The first release is one target, one timer, and a clear success/failure loop.
