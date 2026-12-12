# Damageable cars

Ordinary passenger cars and trail buggies start with 100 HP. Police cars have 3× health (300), and pickups, electric pickups, and wedge trucks have 2× (200). The first time either player enters a car, its current and maximum HP multiply by 10: 1,000 for a normal car, 3,000 for a police car, or 2,000 for a pickup. Damage percentage is preserved. This bonus stays with that car through exits, transfers, and reloads; entering again never stacks or heals it. Existing destroyed cars stay destroyed.

A collision above 2.5 m/s closing speed removes `ceil((speed - 2.5) * 5)` HP, capped at 100. Repeated reports from the same contact do not subtract health every frame. There is no automatic repair. Bars show each car's own maximum HP and use its remaining percentage for color and fill.

A health bar appears for two seconds after damage and four seconds whenever you enter a surviving car, including a previously boosted car. The driven car's temporary HUD bar shows current/max HP and the 10× boost; nearby cars get overhead bars. Split-screen uses each player's own viewport. These are HTML elements, with no new models, materials, or shader variants.

At zero HP the car disappears and stops colliding. An occupant returns to walking and can enter a surviving car. Travel shortcuts and ordinary Reset Game cannot restore a destroyed car.

Coverage includes parked cars, street and freeway traffic, police cars, both players' cars, unattended cars, buggies, and cars on a tow lift. Buses, semis, construction vehicles, motorcycles, bicycles, boats, trains, and aircraft retain their existing behavior and can damage cars through collisions. Houses are unchanged.

## Persistence

The `lamp.save.carState` browser save records sparse HP, destroyed IDs, ownership transfers, and the current car for each player. Cars retain identity and HP when taken from traffic, parked, swapped, wrecked, lifted, or lowered. Destruction survives streaming, reloads, quality changes, and ordinary resets. It is local to this site's origin; explicitly clearing the saved world starts over.

A car on a tow lift reloads parked at its last saved location, keeping its identity and HP. The tow attachment itself is not saved. If browser storage fails, removal still works in memory and a notice reports that the state could not be saved.

The independent decorative distant traffic fleets are disabled. Interactive street/freeway traffic and their existing distance models remain; fewer cars are visible from high above the city.

## Verification

Run the state and graphics-tier regression tests with Node:

```powershell
node tests/car-damage.test.mjs
node --experimental-vm-modules tests/device-tier.test.mjs
```

The browser checks use the actual game and scene adapters, including physical contacts. They cover destruction of more than 40 cars, reset/reload persistence, entry after destruction, parked-car chain reactions, car swaps, towing, both players, health bars, buggies, police/freeway cars, and a phone-to-slow quality change.

Start the local test server in one terminal:

```powershell
python tests/browser-server.py 8011
```

Start a separate test Chrome with its own profile. This example uses software rendering so it can run without a hardware GPU:

```powershell
$carTestProfile = Join-Path $env:TEMP 'ann-arbor-car-tests'
Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -WindowStyle Hidden -ArgumentList @(
  '--headless=new', '--no-first-run', '--no-default-browser-check',
  '--remote-debugging-port=9223', "--user-data-dir=$carTestProfile",
  '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
  '--window-size=1100,800', 'about:blank'
)
node tests/car-browser-test.mjs
node tests/car-transfers-browser-test.mjs
```

Run the two browser tests sequentially. Each uses a fresh `car-test-<timestamp>.localhost:8011` origin, then keeps that origin through its reload tests. The server exposes scene handles only in its served copy of `main.js`; production files do not expose them. The test helper disables browser caching so it checks the current source.

Software rendering verifies functionality, not Intel/NVIDIA performance or collision feel. Tune the damage threshold and curve in `Web/js/car-damage.js` after playtesting.
