'use strict';

const { test, afterEach } = require('node:test');
const assert = require('node:assert');
const createPlugin = require('../index.js');

const STATE_PATH = 'network.internet.state';
const flush = () => new Promise(resolve => setImmediate(resolve));

let plugin;

afterEach(async () => {
  plugin.stop();
  await flush();
  delete globalThis.__signalk_containerManager;
});

function setup({ initialState, running = false } = {}) {
  const calls = [];
  const env = {
    calls,
    running,
    failures: 0,
    status: null,
    error: null,
    registration: null,
    updateResult: null
  };
  let onDelta;

  globalThis.__signalk_containerManager = {
    whenReady: async () => {},
    getRuntime: () => ({ runtime: 'docker' }),
    ensureRunning: async () => {
      calls.push('start');
      if (env.failures > 0) {
        env.failures -= 1;
        throw new Error('pull failed');
      }
      env.running = true;
    },
    stop: async () => {
      calls.push('stop');
      if (env.failures > 0) {
        env.failures -= 1;
        throw new Error('stop failed');
      }
      env.running = false;
    },
    updates: {
      sources: { githubReleases: repo => ({ repo }) },
      register: registration => { env.registration = registration; },
      unregister: () => { env.registration = null; },
      getLastResult: () => env.updateResult,
      checkOne: async () => {
        calls.push('check');
        env.updateResult = { updateAvailable: false, reason: 'up-to-date' };
      }
    }
  };

  // Wie im Server: Der Pfad selbst liefert ein Objekt, erst ".value" den Wert.
  const model = initialState === undefined
    ? {}
    : {
      [STATE_PATH]: { value: initialState },
      [`${STATE_PATH}.value`]: initialState
    };

  plugin = createPlugin({
    setPluginStatus: message => { env.status = message; },
    setPluginError: message => { env.error = message; },
    error() {},
    debug() {},
    getSelfPath: path => model[path],
    subscriptionmanager: {
      subscribe(_command, unsubscribes, _onError, callback) {
        onDelta = callback;
        unsubscribes.push(() => {});
      }
    }
  });

  env.publish = async value => {
    onDelta({ updates: [{ values: [{ path: STATE_PATH, value }] }] });
    await flush();
  };
  env.start = async internetStates => {
    plugin.start({ token: 'test', internetStates });
    await flush();
  };

  return env;
}

test('startet sofort, wenn der Status beim Start schon online ist', async () => {
  const env = setup({ initialState: 'online' });
  await env.start(['online']);
  assert.deepStrictEqual(env.calls, ['start']);
});

test('"*" startet den Tunnel nicht bei bereits anliegendem metered', async () => {
  const env = setup({ initialState: 'metered' });
  await env.start(['online', '*']);
  assert.ok(!env.calls.includes('start'));
});

test('stoppt einen aus einem früheren Lauf übrigen Container genau einmal', async () => {
  const env = setup({ initialState: 'metered', running: true });
  await env.start(['online']);
  await env.publish('metered');
  assert.strictEqual(env.running, false);
  assert.deepStrictEqual(env.calls, ['stop']);
  assert.match(env.status, /deaktiviert/);
});

test('versucht einen fehlgeschlagenen Start erneut, mit wachsendem Abstand', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ initialState: 'online' });
  env.failures = 2;
  await env.start(['online']);
  assert.match(env.error, /pull failed/);

  t.mock.timers.tick(30_000);
  await flush();
  assert.strictEqual(env.calls.length, 2);

  t.mock.timers.tick(59_999);
  await flush();
  assert.strictEqual(env.calls.length, 2);

  t.mock.timers.tick(1);
  await flush();
  assert.strictEqual(env.running, true);
  assert.match(env.status, /aktiv/);

  t.mock.timers.tick(600_000);
  await flush();
  assert.strictEqual(env.calls.length, 3);
});

test('versucht ein fehlgeschlagenes Stoppen erneut', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ initialState: 'offline', running: true });
  env.failures = 1;
  await env.start(['online']);
  assert.strictEqual(env.running, true);
  t.mock.timers.tick(30_000);
  await flush();
  assert.strictEqual(env.running, false);
});

test('kein neuer Versuch, nachdem das Plugin gestoppt wurde', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ initialState: 'online' });
  env.failures = 1;
  await env.start(['online']);
  plugin.stop();
  await flush();
  t.mock.timers.tick(600_000);
  await flush();
  assert.deepStrictEqual(env.calls, ['start', 'stop']);
});

test('stoppt auch nach einem fehlgeschlagenen Start, wenn der Status wechselt', async () => {
  const env = setup({ initialState: 'offline' });
  await env.start(['online']);
  env.failures = 1;
  await env.publish('online');
  await env.publish('metered');
  assert.deepStrictEqual(env.calls, ['stop', 'start', 'stop']);
});

const DRIFT = { updateAvailable: true, reason: 'digest-drift' };
const POLL_MS = 10 * 60 * 1000;

async function startWithUpdate(t, env, internetStates) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await env.start(internetStates);
  env.updateResult = DRIFT;
  t.mock.timers.tick(POLL_MS);
  await flush();
}

test('meldet den Container zur Update-Prüfung an und wieder ab', async () => {
  const env = setup({ initialState: 'online' });
  await env.start(['online']);
  assert.strictEqual(env.registration.containerName, 'cloudflare-tunnel');
  assert.strictEqual(env.registration.currentTag(), 'latest');
  plugin.stop();
  assert.strictEqual(env.registration, null);
});

test('wendet ein gemeldetes Update genau einmal an', async t => {
  const env = setup({ initialState: 'online' });
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['start', 'start', 'check']);
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.strictEqual(env.calls.length, 3);
});

test('aktualisiert nicht bei metered, sondern erst wieder bei online', async t => {
  const env = setup({ initialState: 'metered' });
  await startWithUpdate(t, env, ['online', 'metered']);
  assert.deepStrictEqual(env.calls, ['start']);
  await env.publish('online');
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.deepStrictEqual(env.calls, ['start', 'start', 'check']);
});

test('ein Update startet keinen gestoppten Tunnel', async t => {
  const env = setup({ initialState: 'offline' });
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['stop']);
});

test('startet den Tunnel nach einem fehlgeschlagenen Update erneut', async t => {
  const env = setup({ initialState: 'online' });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await env.start(['online']);
  env.updateResult = DRIFT;
  env.failures = 1;
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.match(env.error, /pull failed/);
  t.mock.timers.tick(30_000);
  await flush();
  assert.deepStrictEqual(env.calls, ['start', 'start', 'start']);
  assert.match(env.status, /aktiv/);
});

test('meldet sich nach einem Neustart von signalk-container neu an', async t => {
  const env = setup({ initialState: 'online' });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await env.start(['online']);
  env.registration = null;
  globalThis.__signalk_containerManager = { ...globalThis.__signalk_containerManager };
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.ok(env.registration);
});

test('läuft auch mit einem signalk-container ohne Update-Prüfung', async t => {
  const env = setup({ initialState: 'online' });
  delete globalThis.__signalk_containerManager.updates;
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['start']);
  assert.strictEqual(env.error, null);
});
