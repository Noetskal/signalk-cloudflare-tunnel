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

  // As in the server: the path itself returns an object, only ".value" the value.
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

test('starts right away if the status is already online', async () => {
  const env = setup({ initialState: 'online' });
  await env.start(['online']);
  assert.deepStrictEqual(env.calls, ['start']);
});

test('"*" does not start the tunnel if the status is already metered', async () => {
  const env = setup({ initialState: 'metered' });
  await env.start(['online', '*']);
  assert.ok(!env.calls.includes('start'));
});

test('stops a container left over from an earlier session exactly once', async () => {
  const env = setup({ initialState: 'metered', running: true });
  await env.start(['online']);
  await env.publish('metered');
  assert.strictEqual(env.running, false);
  assert.deepStrictEqual(env.calls, ['stop']);
  assert.match(env.status, /stopped/);
});

test('retries a failed start with increasing delay', async t => {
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
  assert.match(env.status, /running/);

  t.mock.timers.tick(600_000);
  await flush();
  assert.strictEqual(env.calls.length, 3);
});

test('retries a failed stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = setup({ initialState: 'offline', running: true });
  env.failures = 1;
  await env.start(['online']);
  assert.strictEqual(env.running, true);
  t.mock.timers.tick(30_000);
  await flush();
  assert.strictEqual(env.running, false);
});

test('does not retry after the plugin was stopped', async t => {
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

test('stops after a failed start when the status changes', async () => {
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

test('registers and unregisters the container for update checks', async () => {
  const env = setup({ initialState: 'online' });
  await env.start(['online']);
  assert.strictEqual(env.registration.containerName, 'cloudflare-tunnel');
  assert.strictEqual(env.registration.currentTag(), 'latest');
  plugin.stop();
  assert.strictEqual(env.registration, null);
});

test('applies a reported update exactly once', async t => {
  const env = setup({ initialState: 'online' });
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['start', 'start', 'check']);
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.strictEqual(env.calls.length, 3);
});

test('does not update while metered, but once online again', async t => {
  const env = setup({ initialState: 'metered' });
  await startWithUpdate(t, env, ['online', 'metered']);
  assert.deepStrictEqual(env.calls, ['start']);
  await env.publish('online');
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.deepStrictEqual(env.calls, ['start', 'start', 'check']);
});

test('an update does not start a stopped tunnel', async t => {
  const env = setup({ initialState: 'offline' });
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['stop']);
});

test('restarts the tunnel after a failed update', async t => {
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
  assert.match(env.status, /running/);
});

test('registers again after signalk-container restarts', async t => {
  const env = setup({ initialState: 'online' });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await env.start(['online']);
  env.registration = null;
  globalThis.__signalk_containerManager = { ...globalThis.__signalk_containerManager };
  t.mock.timers.tick(POLL_MS);
  await flush();
  assert.ok(env.registration);
});

test('works with a signalk-container without update checks', async t => {
  const env = setup({ initialState: 'online' });
  delete globalThis.__signalk_containerManager.updates;
  await startWithUpdate(t, env, ['online']);
  assert.deepStrictEqual(env.calls, ['start']);
  assert.strictEqual(env.error, null);
});

test('treats captive as its own status, not as unknown', async () => {
  const env = setup({ initialState: 'captive' });
  await env.start(['online', '*']);
  assert.ok(!env.calls.includes('start'));
  plugin.stop();
  await flush();

  const allowed = setup({ initialState: 'captive' });
  await allowed.start(['captive']);
  assert.deepStrictEqual(allowed.calls, ['start']);
});

test('"*" starts the tunnel without a status', async () => {
  const env = setup();
  await env.start(['*']);
  assert.deepStrictEqual(env.calls, ['start']);
});

test('points to signalk-internet when there is no status', async () => {
  const env = setup();
  await env.start(['online']);
  assert.match(env.status, /signalk-internet/);
});

test('every selectable status has a label', () => {
  setup();
  const { items } = plugin.schema.properties.internetStates;
  assert.strictEqual(items.enum.length, items.enumNames.length);
});
