# Damageable cars implementation plan

Status: implemented. See [damageable-cars.md](damageable-cars.md) for current behavior and verification commands. The design below records the scope and implementation decisions.

## Goal and scope

Every car loses health from collisions. Its health bar appears when health changes. At zero health, the car disappears, stops colliding, and never returns in the same saved world, including after leaving the area or reloading the page. Houses remain unchanged.

The feature reuses existing models and collision physics. It needs no new 3D assets, damaged models, explosions, or fracture simulation.

"All cars" covers every passenger-car body in `BODY_SPECS`, including sports cars, sedans, wagons, SUVs, pickups, vans, taxis, police cars, and emergency variants of those bodies. This applies to parked cars, street traffic, nearby freeway traffic, the player's current and unattended cars, cars driven by the second player, and cars carried by a tow truck or rollback. Include the trail buggy as a car. Changing who drives a car must not change its health or identity.

Buses, semis, construction and airport machinery, motorcycles, bicycles, boats, trains, and aircraft are separate vehicle classes and do not receive health in this car-only feature. They can still damage a car through an existing collision. Use one explicit kind classifier; `activeMode === 'car'` alone is insufficient because that mode also controls non-car vehicles.

### Gameplay defaults

- Start ordinary cars at 100 HP, police at 3×, and pickups/electric trucks at 2×. A car's first player entry multiplies its current and maximum HP by 10 once, preserving its damage percentage and keeping the bonus across transfers/reloads. No automatic healing or repair mechanic.
- Use relative closing speed along the collision normal, measured before the collision response. Faster impacts cause more damage. Start with a small tunable threshold and a simple capped damage curve; tune through play rather than changing the existing physics.
- Apply damage to both eligible cars in a car-to-car impact. A car hitting a solid object takes damage itself. Include NPC-to-NPC collisions and parked-car chain reactions, not only the player's first contact.
- Suppress duplicate reports and repeated damage while the same pair stays in contact. A separated pair can produce a new impact. Use a contact episode plus a short cooldown, rather than a per-frame HP subtraction.
- Show a small bar above each damaged car for two seconds after its latest damage. Refresh the timer on subsequent hits. Show a temporary HUD bar for the driven car when its overhead bar is outside the camera view.
- At zero HP, remove the car in that frame, after collision processing and before rendering. No replacement car is awarded.
- If a player occupies it, safely place that player on foot using the existing exit placement logic, stop the car's movement and effects, and move the camera to the player. The player can enter another surviving car.

### Meaning of permanent

Destroyed-car IDs are permanent records in the current browser save. Driving away, streaming, changing quality or time, hot reload, restarting the server, refreshing, swapping cars, and ordinary gameplay reset must not restore them. Existing reset helpers must consult this record.

Only an explicit deletion of the saved world can start with those cars again. No new reset UI is required for this feature. Browser storage is local to the site's origin; clearing that storage or opening another origin creates a separate save. Check storage write results and show a brief notice if persistence fails; keep destruction effective in memory rather than silently claiming it was saved.

## What the current code provides

| Area | Existing support | Required change |
| --- | --- | --- |
| [controllers.js](../Web/js/controllers.js) | `reportCollision`, wall impacts, `shoveParked`, player entry/exit, and `restyleCar` | Share collision events, cover missing impact paths, and carry identity through controller changes. Guard mode switching and visibility updates against destroyed cars. |
| [traffic.js](../Web/js/traffic.js) | Collision reports, ordinary and freeway traffic, `takeCar`, police behavior, and pooled respawning | Persistent fleet identity, damage-aware spawn/selection logic, removal from traffic bookkeeping, and ownership transfer. |
| [parked-cars.js](../Web/js/parked-cars.js) | `gone`, `forget`, `goneAt`, streamed cells, `take`/`replay`, and rolling-car collisions | Persist health and destruction independently of the bounded swap history; expose destruction and impact events. |
| [main.js](../Web/js/main.js) | Save/restore, collision-grid updates, traffic-to-wreck conversion, car swaps, and reset | Own the damage system, save ordering, transfer lifecycle, and deferred removals. |
| [audio-system.js](../Web/js/audio-system.js) | Subscribes to the single collision listener on controllers and traffic | Preserve crash audio while introducing multiple subscribers and independent cleanup. |
| [special-vehicles.js](../Web/js/special-vehicles.js), [trailers.js](../Web/js/trailers.js) | Buggy lifecycle, lifting/lowering cars, and pickup/trailer ownership | Carry identity and health through these paths; prevent `home`, `claim`, and lowering from restoring destroyed cars. |
| [golf-play.js](../Web/js/golf-play.js) | `tagPin` projects a world position into an HTML overlay | Reuse the positioning pattern for lightweight, temporary health bars. |
| [lamp-game.js](../Web/lamp-game.js) | `save` and `load` wrappers | Use these wrappers for a versioned car-state save. |

Important constraints found in the code:

- The collision event object is reused synchronously. Copy IDs and numeric impact fields before queuing work; do not retain the event object itself.
- Setting a collision listener currently replaces the previous one, and audio clears it on disposal. A second independent subscription cannot be added safely without changing this contract.
- `forget` hides a parked car and disables its collider, but does not by itself prevent regeneration from a parking spot. `parkedSwaps` keeps only 40 operations, so it cannot be the permanent destruction ledger.
- Traffic pool size and slot roles depend on the quality tier. Raw array indices, paint colors, render-instance indices, and current positions are not durable car IDs.
- A hard crash can turn a traffic car into a separate parked wreck. The original traffic record can otherwise respawn, while the wreck is later cleaned up. Both representations must refer to one logical car.
- Player cars are restyled on a reused entity/root. Visibility and travel-mode code can show that root again, so hiding it once is insufficient.

## Design

### 1. One car identity across every representation

Add a small `car-damage.js` module with no rendering dependency. It owns identity lookup, HP, contact deduplication, destroyed IDs, and pending destruction. Each world representation registers an adapter for reading its position and removing it from its owning subsystem.

A logical car has a stable ID, kind, HP, and lifecycle state: available in its source fleet/spot, controlled, relocated/parked, wrecked, or destroyed. Rendering instances and controller entities are representations of that logical car. Unregistering a representation during streaming is not destruction.

Assign IDs as follows:

- Parked cars: original parking source plus a stable spot key, including height/floor. Preserve the original ID after the car moves. Check for coordinate-key collisions and use a deterministic source index where necessary.
- Traffic: establish a fixed logical fleet with separate namespaces for street, freeway, and police/reserve roles. Build its IDs and appearance deterministically before applying quality-tier limits. A tier selects a stable subset; it must not renumber the fleet or refill a destroyed slot with a fresh ID. Healthy cars may retain the existing offscreen relocation behavior.
- Starter cars: a persistent ID per local player, bound to the saved world.
- Buggy and other car records outside the two main fleets: stable source IDs.
- Any genuinely new car record: allocate from a saved monotonic counter. A transfer, crash, tow, reload, or renderer rebuild must never allocate a replacement ID.

Keep ID and HP separate from `carLook`; copying appearance alone must not duplicate a vehicle. Update `take`, `leave`, `restyleCar`, held-car tracking, tow lift/lower, and wreck conversion to transfer the same ID. Replace ownership comparisons based on matching kind/color with ID comparisons.

### 2. A durable, authoritative save

Use a versioned `carState` record through `save`/`load`, containing the world seed/fleet version, allocated-ID counter, sparse damaged-car HP, destroyed IDs, transferred-car ownership/location records, and each player's current car ID. Healthy cars in their original source need no per-car save entry.

This record is authoritative over `player.carLook` and legacy `parkedSwaps`: a stale player snapshot or swap replay must not resurrect a destroyed car. Load it before activating cars, applying saved player mode, or replaying relocated cars. Preserve the whole transferred-car state needed to avoid duplicating a taken traffic car at its source. Keep legacy swap replay only as a migration input, not a second independent authority.

Batch ordinary HP saves briefly and flush on the existing save/visibility hooks. Save a destruction and its ownership change together promptly. Never evict destroyed IDs when history grows; compact the representation if necessary without dropping IDs. Validate saved data and migrate older saves that lack IDs, assigning starter/source IDs or durable legacy-instance IDs as appropriate. A future incompatible fleet schema needs an explicit migration, not a silent fresh world.

### 3. Damage events and safe removal

Replace single-listener ownership with subscriptions that return an unsubscribe function. Adapt audio to the same interface, including teardown, and register every local player's controller. Keep existing physics and audio behavior intact.

Normalize events from controller impacts, traffic contacts, and parked-car `bump`/`settleParked` paths into stable car IDs and pre-response impact speed. Audit other existing car collision paths, including unattended player cars, tumble contacts, and tow-car contacts. Add missing notifications at existing contact/impulse sites; do not run a second world collision scan. Never use overlap depth alone as damage.

Resolve damage once per contact episode. Mark zero-HP cars destroyed immediately in the logical state and queue subsystem cleanup at a safe point before rendering. Later collision handlers and hard-hit/wreck callbacks must check that state, so one lethal collision cannot also create a surviving wreck. Nonlethal wreck transitions carry remaining HP and the same ID.

Removal must cover body, wheels, lights, shadows, attached visual accessories, collision boxes/grid entries, selection/pickup lists, rolling/tumble state, traffic lane occupancy, held-car records, and police pursuit references. Preserve shared geometry/materials used by surviving cars. Destroying a mounted car clears the carrier's reference; attached trailers must be detached safely or removed consistently, with no invisible colliders or duplicated contents.

Make destruction idempotent. Repeated events, old callbacks, or a later cleanup pass must neither remove another car nor apply destruction twice.

### 4. Respawn and player safeguards

Every spawn/rebuild path checks the destruction ledger, including police dispatch, streamed parking, replay, reset, wreck cleanup, special-vehicle home/claim logic, and saved-player restoration. A taken or relocated traffic car also remains reserved to its logical owner; pool recycling must not produce a second copy.

Destroyed cars do not count as live lane obstacles, selectable cars, pursuit units, or target population slots. Do not create new IDs to compensate for destruction. The available population can therefore decrease, and an empty surviving fleet must remain valid.

When a controlled car dies, complete the exit to a valid nearby standing position before clearing its transform. Check ground height, overlapping traffic, and existing placement helpers. Clear coasting/tumble, sound, lights, and camera references. Disable travel shortcuts that would summon that dead car; offer walking or entering a surviving car instead. Apply the same behavior to the second local player. After a reload or ordinary reset, a player whose car is destroyed starts on foot.

### 5. Distant traffic scope decision

`createHighwayTraffic` in `traffic.js` and `createFarArterials` in `far-traffic.js` create separate decorative fleets outside the interactive traffic radius. They are not alternate representations of the nearby cars and have no identity-preserving handoff.

For this implementation, do not construct these two decorative fleets. Keep the existing interactive street and freeway fleets and their own near/far rendering models. This avoids a large traffic-handoff rewrite and prevents visible background cars from bypassing the damage rules. The visual tradeoff is fewer cars visible from far away, especially from the helicopter. No new long-range traffic simulation is part of this plan.

### 6. Temporary health UI

Add `car-health-ui.js` and minimal CSS. Reuse projected HTML labels instead of creating meshes, textures, or materials for bars. Maintain a small pool of elements only for recently damaged, visible cars; release them when their timers expire or their IDs are destroyed. Clamp values, include a numeric HP value, and avoid relying on color alone.

Project into the correct viewport for split screen, hide bars behind the camera or beyond the display range, and do not intercept pointer input. Bound the number of overhead bars and prioritize the nearest recently hit cars. Keep the driven car's temporary HUD feedback visible in first-person view. Respect reduced motion for any fade/transition.

## Implementation order

1. **Identity, state, and save foundation.** Add the car classifier, stable-ID scheme, registry, save migration, ownership rules, and destruction ledger. Establish tier-independent traffic identities before implementing removal.
2. **Collision subscriptions and parked cars.** Preserve audio; connect direct and chain-reaction impacts; implement parked-car removal and temporary health bars. Verify persistence beyond 40 destroyed cars and streaming reloads.
3. **Moving cars and wrecks.** Connect street/freeway/police cars, safe removal, spawn guards, and traffic-to-wreck identity transfer. Omit the independent decorative fleets at this stage.
4. **Controlled and transferred cars.** Complete entry/exit, swaps, both local players, buggy lifecycle, towing, persistence, shortcut guards, and safe player exit on destruction.
5. **Integration and tuning.** Exercise every supported car source and transition, adjust impact damage and bar timing through play, and verify frame cost on the working low graphics tier.

These are implementation milestones, not separate final scopes. The feature is complete only when parked, moving, and player-controlled cars all follow the same rules.

## Verification and completion criteria

Use focused unit tests for state and meaningful integration checks for subsystem transitions. Avoid screenshot-only tests as evidence of permanent removal.

- Below-threshold contact causes no damage; stronger impacts reduce HP predictably. One contact reported by multiple systems applies once, continuous contact does not grind away HP, and a separated/repeated impact can damage again.
- Car-to-car collisions damage both eligible participants, including NPC collisions and parked-car chain reactions. Non-car objects never acquire health accidentally.
- Zero HP is terminal and idempotent. All visual parts, collision, audio, selection, lane occupancy, and pursuit references disappear without affecting a surviving car sharing the same meshes.
- Destroy parked, moving street, freeway, police, player, unattended player, and buggy cars. Revisit their source locations; none returns.
- Damage a car, enter it, leave it, swap it, tow/lower it, and crash it into a wreck. Its ID and HP remain unchanged by each transfer. Destroy it in any representation; all source and replay paths continue to suppress it.
- Destroy more than 40 cars, leave the area, reload, restart the server at the same origin, change quality tiers and time, and invoke ordinary reset. Destroyed IDs remain absent and partially damaged cars retain HP.
- Destroy a car in the same frame that the hard-hit callback would create a wreck. No replacement wreck or recycled source car appears.
- Destroy each local player's current car, including first-person and split-screen views. Walking and camera control remain usable; travel shortcuts cannot recreate the car; entering a surviving car still works.
- Exhaust an active traffic subset. No automatic replacement IDs, invalid nearest-car selections, stuck lane occupancy, or empty-list errors occur.
- Verify healthy old saves migrate, corrupt entries are handled without a startup crash, and failed writes show that persistence is unavailable. A stale `player` save cannot override a valid destroyed-car record.
- Health bars appear only after damage, refresh on further hits, track the proper viewport, and disappear on timeout/destruction. No bar elements or event subscriptions accumulate after hot reload or player changes.
- Compare against the current working graphics configuration: no added shader variants or per-car draw calls, no full-city per-frame scan for damage, no context-loss regression, and no noticeable hitch from ordinary damage or destruction saves.

The main engineering risk is preserving identity through recycling and ownership changes. Health subtraction and the bar itself are small additions. Keeping the existing instanced rendering and omitting decorative far fleets keeps the work focused on that lifecycle problem.
