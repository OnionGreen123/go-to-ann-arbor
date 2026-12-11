// Dependency-free helper for the isolated local browser tests.
export async function connect(port = 9223) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.type === 'page');
  if (!target) throw new Error('Start a test Chrome with --remote-debugging-port=9223');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  let sequence = 0;
  const pending = new Map(), errors = [];
  socket.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result);
    }
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') errors.push(msg.params.args.map((a) => a.value || a.description).join(' '));
  };
  function send(method, params = {}) {
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 45000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async function evaluate(expression) {
    const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description || reply.exceptionDetails.text);
    return reply.result?.value;
  }
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Network.setBypassServiceWorker', { bypass: true });
  return { send, evaluate, errors, close: () => socket.close() };
}

export async function ready(browser, seconds = 240) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    if (await browser.evaluate('Boolean(window.__carTest && window.__carTest.renderer.info.frame > 2 && document.getElementById("loading-overlay")?.classList.contains("hidden"))')) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Game did not start: ${browser.errors.join('\n')}`);
}

export async function freshGame(browser) {
  // A fresh loopback origin isolates saves from all previous test runs. Reloads
  // within a run use the same origin and exercise real localStorage persistence.
  const url = await browser.evaluate('location.href');
  if (url !== 'about:blank' && !/^http:\/\/(?:127\.0\.0\.1|car-test-\d+\.localhost):8011\//.test(url)) throw new Error('Use the isolated test Chrome, not a personal browser');
  // Runtime.enable replays the previous page's console history on connection.
  // Discard it before navigating, while still retaining every new test error.
  await browser.send('Runtime.discardConsoleEntries');
  browser.errors.length = 0;
  const origin = `http://car-test-${Date.now()}.localhost:8011`;
  await browser.send('Page.navigate', { url: `${origin}/?tier=phone` });
  for (let i = 0; i < 100; i++) {
    try { if (await browser.evaluate('location.origin') === origin) break; } catch { /* Navigating. */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (await browser.evaluate('location.origin') !== origin) throw new Error('Test origin did not load');
  await ready(browser);
  const hp = await browser.evaluate('window.__carTest.carDamage.snapshot().hp');
  if (Object.keys(hp).length) throw new Error('Expected a fresh test world');
}

export function runInGame(browser, fn) {
  return browser.evaluate(`(() => {
    const defeat = (damage, car) => {
      for (let i = 0; i < 60 && !damage.dead(car); i++) damage.hit({ a: car, b: {}, speed: 30 });
      damage.flushDestroyed();
      if (!damage.dead(car)) throw new Error('Test impacts did not destroy the car');
    };
    return (${fn.toString()})();
  })()`);
}

if (process.argv[1]?.endsWith('browser-cdp.mjs')) {
  const browser = await connect();
  try {
    if (process.argv[2] === 'load') {
      await browser.send('Page.navigate', { url: 'http://127.0.0.1:8011/?tier=phone' });
      await ready(browser);
    }
    console.log(JSON.stringify(await browser.evaluate(process.argv[2] === 'eval' ? process.argv[3] :
      '({ ready: !!window.__carTest, status: document.getElementById("loading-status")?.textContent, mode: window.__carTest?.controllerManager.activeMode, carId: window.__carTest?.controllerManager.entities.car.carId })')));
    console.log(JSON.stringify({ errors: browser.errors.slice(-10) }));
  } finally { browser.close(); }
}
