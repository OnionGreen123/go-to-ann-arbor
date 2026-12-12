# Marked-car contracts

While driving a surviving car, click **Start contract** on the objective card or the diamond **Contract** button in the toolbar. With a gamepad, press View to focus the existing toolbar, move to Contract, and press A. The card's buttons also support keyboard focus/Enter and touch.

On foot, walk up to a surviving car and press **F** to enter it. The toolbar's Contract button explains this requirement when you are not ready. **Drive / 2** cannot revive your last car if it was destroyed. If an already open development tab is missing the contract card after an update, hard-refresh with **Ctrl+Shift+R** to load the current code.

One nearby street-parked car becomes the target. You have **90 seconds** to destroy it. The card shows its current/max health, distance, and remaining time. A coral marker or screen-edge arrow points to it, and a diamond pin appears on the minimap and full map without changing your GPS route.

Completion awards **100 points plus the whole seconds remaining**. Completed contracts, total points, and best completion time are saved locally for this browser origin. Press **Next contract** to try another. If no eligible target is nearby, drive to another street; the game does not create new cars for contracts.

The target keeps its identity when pushed, entered, parked, or towed. Entering still applies the normal one-time 10x health bonus. Any destruction of that specific car counts, including traffic collisions and chain reactions. Destroying other cars does not complete the objective. All damage and destruction remain permanent under the existing car rules.

In split screen, both players share one contract and score. Each has a direction/distance marker, and either can complete the objective. Losing your own car does not end the attempt; enter another surviving car and continue.

The timer uses real elapsed time and does not pause on the map or in a background tab. Teleport, Reset Game, page reload, quality reload, and app teardown cancel unfinished attempts without a reward. They do not undo car damage or completed results. Unfinished contracts are not restored after restarting the page.

## Implementation notes

- `car-contracts.js` contains the pure clock/scoring state machine and the adapter that follows a single car ID through existing damage/binding events.
- `parked-cars.js` queries materialized ground-level street cars only when requested. It excludes owned, dead, and already player-boosted cars. A moved target leaving a streamed cell is preserved as a relocated car; stationary targets are reacquired when their source cell returns.
- `car-contract-ui.js` provides bounded HTML cards/markers, with no new scene meshes, shader variants, or damage calculations. `city-map.js` draws the target on its existing canvases.
- Saved `contractProgress` is versioned and contains `completed`, `score`, and `bestSeconds`. Reward writes wait for car destruction to save first. Storage failures retain in-memory results, display a notice, and retry without duplicating rewards. The two storage records are not an atomic transaction; a browser crash between writes can lose a reward.

## Verification

```powershell
node tests/car-contracts.test.mjs
node tests/car-damage.test.mjs
node --experimental-vm-modules tests/device-tier.test.mjs
```

Using the isolated server/Chrome setup in [damageable-cars.md](damageable-cars.md#verification), run these sequentially:

```powershell
node tests/car-contracts-browser-test.mjs
node tests/car-browser-test.mjs
node tests/car-transfers-browser-test.mjs
```

The contract checks cover actual target selection through the UI, maps, entry/towing, streaming and relocation, completion, both local players, cancellation, saved results, responsive layouts, and bounded UI. The state tests cover exact deadline ordering and failed saves with injected clocks/storage. Browser screenshots are written to the OS temporary directory. Software-rendered browser checks verify functionality, not hardware-GPU performance.
