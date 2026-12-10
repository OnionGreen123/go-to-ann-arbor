// Run with: node --experimental-vm-modules tests/device-tier.test.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';

const source = await readFile(new URL('../Web/js/device-tier.js', import.meta.url), 'utf8');

async function selectTier({ tier, gpu = 'NVIDIA', choice = 'auto', userAgent = 'Chrome', device = {} } = {}) {
  const gl = {
    getExtension(name) {
      if (name === 'WEBGL_debug_renderer_info') return { UNMASKED_RENDERER_WEBGL: 1 };
      if (name === 'WEBGL_lose_context') return { loseContext() {} };
      return null;
    },
    getParameter() { return gpu; }
  };
  const context = createContext({
    URLSearchParams,
    navigator: { userAgent, platform: 'Win32', maxTouchPoints: 0, deviceMemory: 8, hardwareConcurrency: 24 },
    window: {},
    location: { search: tier ? `?tier=${tier}` : '' },
    localStorage: { getItem() { return choice; } },
    document: { createElement() { return { getContext() { return gl; } }; } }
  });
  const runtime = new SyntheticModule(['log', 'load'], function () {
    this.setExport('log', () => {});
    this.setExport('load', () => null);
  }, { context });
  const platform = new SyntheticModule(['default'], function () {
    this.setExport('default', device);
  }, { context });
  const module = new SourceTextModule(source, { context });
  await module.link((specifier) => {
    if (specifier === '../lamp-game.js') return runtime;
    if (specifier === '../lamp-device.js') return platform;
    throw new Error(`Unexpected import: ${specifier}`);
  });
  await module.evaluate();
  return module.namespace.TIER;
}

for (const tier of ['slow', 'phone', 'xbox']) {
  test(`${tier} does not inherit full-quality ambient occlusion`, async () => {
    const selected = await selectTier({ tier });
    assert.equal(selected.ao, false);
    assert.equal(selected.shadows, false);
    assert.equal(selected.bloom, false);
  });
}

for (const [name, options] of [
  ['Intel auto-detection', { gpu: 'ANGLE (Intel, Intel(R) Graphics)' }],
  ['saved lighter choice', { choice: 'lighter' }],
  ['phone URL override', { tier: 'phone' }],
  ['actual mobile browser', { userAgent: 'Android' }]
]) {
  test(`${name} uses conservative shader compilation`, async () => {
    const selected = await selectTier(options);
    assert.equal(selected.ao, false);
    assert.equal(selected.compilePool, 1);
    assert.equal(selected.backgroundCompile, false);
  });
}

for (const tier of ['full', 'light']) {
  test(`${tier} retains its visual effects and shader warm-up`, async () => {
    const selected = await selectTier({ tier, gpu: 'Intel' });
    assert.equal(selected.name, tier);
    assert.equal(selected.ao, true);
    assert.equal(selected.shadows, true);
    assert.equal(selected.bloom, true);
    assert.notEqual(selected.backgroundCompile, false);
  });
}
