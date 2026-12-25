'use strict';

const PLUGIN_ID = 'signalk-cloudflare-tunnel';
const CONTAINER_NAME = 'cloudflare-tunnel';
const IMAGE = 'cloudflare/cloudflared';
const IMAGE_TAG = 'latest';
const RELEASES_REPO = 'cloudflare/cloudflared';
const INTERNET_STATE_PATH = 'network.internet.state';
// All states signalk-internet publishes. It publishes null when it stops.
const KNOWN_INTERNET_STATES = ['online', 'metered', 'captive', 'offline'];
const OTHER_STATES = '*';
const RETRY_MIN_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
// Only reads the last check result from signalk-container, no network access.
const UPDATE_POLL_MS = 10 * 60 * 1000;
// No new image is downloaded in these states.
const NO_UPDATE_STATES = ['metered', 'offline', 'captive'];

module.exports = function cloudflareTunnelPlugin(app) {
  let stopping = false;
  let config = {};
  let currentState = null;
  let manager = null;
  let unsubscribes = [];
  let operationQueue = Promise.resolve();
  // null = unknown: the container may still be running from an earlier session.
  let tunnelRunning = null;
  let retryTimer = null;
  let retryDelayMs = RETRY_MIN_MS;
  let updateTimer = null;
  let updatesManager = null;

  async function waitForManager(timeoutMs = 30000) {
    const started = Date.now();

    while (!stopping && Date.now() - started < timeoutMs) {
      const containerManager = globalThis.__signalk_containerManager;

      if (containerManager) return containerManager;

      await new Promise(resolve => setTimeout(resolve, 250));
    }

    if (stopping) return null;

    throw new Error(
      'signalk-container was not found. Please install and enable it.'
    );
  }

  function selectedStates() {
    return Array.isArray(config.internetStates)
      ? config.internetStates.filter(state =>
        KNOWN_INTERNET_STATES.includes(state) || state === OTHER_STATES
      )
      : ['online'];
  }

  function describeState() {
    return `internet status: ${currentState || 'unknown'}`;
  }

  function enqueueOperation(operation) {
    operationQueue = operationQueue
      .then(operation)
      .catch(error => {
        if (!stopping) {
          const message = error.message || String(error);
          app.setPluginError(`Cloudflare Tunnel: ${message}`);
          app.error(`signalk-cloudflare-tunnel: ${message}`);
          scheduleRetry();
        }
      });

    return operationQueue;
  }

  function clearRetry() {
    clearTimeout(retryTimer);
    retryTimer = null;
  }

  function scheduleRetry() {
    clearRetry();

    // signalk-container may have been restarted in the meantime.
    manager = null;

    retryTimer = setTimeout(() => {
      retryTimer = null;
      enqueueOperation(reconcileTunnel);
    }, retryDelayMs);

    retryDelayMs = Math.min(retryDelayMs * 2, RETRY_MAX_MS);
  }

  function setTunnelRunning(running) {
    tunnelRunning = running;
    retryDelayMs = RETRY_MIN_MS;
    clearRetry();
  }

  async function getManager() {
    if (!manager) {
      manager = await waitForManager();

      if (!manager || stopping) return null;

      if (typeof manager.whenReady === 'function') {
        await manager.whenReady();
      }

      if (stopping) return null;

      if (
        typeof manager.getRuntime !== 'function' ||
        !manager.getRuntime()
      ) {
        throw new Error('No Docker or Podman runtime available.');
      }

      if (typeof manager.ensureRunning !== 'function') {
        throw new Error(
          'The installed signalk-container version does not support ensureRunning(). Please update it.'
        );
      }
    }

    return manager;
  }

  function ensureTunnelContainer(containerManager) {
    return containerManager.ensureRunning(CONTAINER_NAME, {
      image: IMAGE,
      tag: IMAGE_TAG,
      command: ['tunnel', '--no-autoupdate', 'run'],
      env: {
        TUNNEL_TOKEN: config.token.trim()
      },
      restart: 'unless-stopped',
      autoUpdateOnFloatingTag: true
    });
  }

  // Registers the container with the update check of signalk-container.
  // Updates are optional: an error here must not affect the tunnel.
  function registerUpdates(containerManager) {
    const updates = containerManager.updates;

    if (!updates || typeof updates.register !== 'function') return;

    try {
      updates.register({
        pluginId: PLUGIN_ID,
        containerName: CONTAINER_NAME,
        image: IMAGE,
        currentTag: () => IMAGE_TAG,
        versionSource: updates.sources.githubReleases(RELEASES_REPO)
      });
      updatesManager = containerManager;
    } catch (error) {
      app.error(
        `signalk-cloudflare-tunnel: update check not available: ${error.message || error}`
      );
    }
  }

  function unregisterUpdates() {
    clearInterval(updateTimer);
    updateTimer = null;

    try {
      updatesManager?.updates.unregister(PLUGIN_ID);
    } catch (error) {
      app.debug(`Unregistering from update checks failed: ${error.message || error}`);
    }

    updatesManager = null;
  }

  // signalk-container only detects new images, applying them is up to the plugin.
  async function applyPendingUpdate() {
    if (
      stopping ||
      tunnelRunning !== true ||
      NO_UPDATE_STATES.includes(currentState)
    ) return;

    const containerManager = globalThis.__signalk_containerManager;

    if (!containerManager) return;

    // The registration is lost when signalk-container restarts.
    if (containerManager !== updatesManager) {
      manager = containerManager;
      registerUpdates(containerManager);
      return;
    }

    const result = containerManager.updates.getLastResult(PLUGIN_ID);

    // Only a fresh result counts, "offline" and "error" are not.
    if (!result?.updateAvailable || result.reason !== 'digest-drift') return;

    app.setPluginStatus('New cloudflared image found, updating the container …');

    // If the call fails, the container state is unknown.
    tunnelRunning = null;
    await ensureTunnelContainer(containerManager);
    setTunnelRunning(true);

    // Otherwise the old result would stay until the next scheduled check.
    try {
      await containerManager.updates.checkOne(PLUGIN_ID);
    } catch (error) {
      app.debug(`Update check failed: ${error.message || error}`);
    }

    if (!stopping) {
      app.setPluginStatus(
        `Tunnel running (${describeState()}).`
      );
    }
  }

  async function reconcileTunnel() {
    if (stopping) return;

    const states = selectedStates();

    const shouldRun =
      states.includes(currentState) ||
      (states.includes(OTHER_STATES) && !KNOWN_INTERNET_STATES.includes(currentState));

    // Start the tunnel
    if (shouldRun) {
      if (tunnelRunning === true) return;

      app.setPluginStatus(
        `Starting tunnel (${describeState()}) …`
      );

      const containerManager = await getManager();

      if (!containerManager || stopping) return;

      // If the call fails, the container state is unknown.
      tunnelRunning = null;
      await ensureTunnelContainer(containerManager);

      setTunnelRunning(true);
      if (!stopping) registerUpdates(containerManager);

      if (!stopping) {
        app.setPluginStatus(
          `Tunnel running (${describeState()}).`
        );
      }

      return;
    }

    // Stop the tunnel, even if the container is left over from an earlier session
    if (tunnelRunning !== false) {
      const containerManager = await getManager();

      if (!containerManager || stopping) return;

      if (typeof containerManager.stop === 'function') {
        app.setPluginStatus(
          `Stopping tunnel (${describeState()}) …`
        );

        // If the call fails, the container state is unknown.
        tunnelRunning = null;
        await containerManager.stop(CONTAINER_NAME);
      }

      setTunnelRunning(false);
    }

    if (!stopping) {
      app.setPluginStatus(
        currentState
          ? `Tunnel stopped (${describeState()}).`
          : 'Tunnel stopped: no internet status received yet. Is signalk-internet installed and enabled?'
      );
    }
  }

  function updateInternetState(state) {
    currentState = typeof state === 'string' ? state : null;
    enqueueOperation(reconcileTunnel);
  }

  function handleDelta(delta) {
    if (!delta || !Array.isArray(delta.updates)) return;

    for (const update of delta.updates) {
      if (!Array.isArray(update.values)) continue;

      for (const value of update.values) {
        if (value.path === INTERNET_STATE_PATH) {
          updateInternetState(value.value);
        }
      }
    }
  }

  return {
    id: PLUGIN_ID,
    name: 'Cloudflare Tunnel',

    description:
      'Runs a Cloudflare Tunnel (cloudflared) in a container managed by signalk-container and starts or stops it depending on the internet status.',

    schema: {
      type: 'object',
      required: ['token'],

      properties: {
        token: {
          type: 'string',
          title: 'Tunnel token',
          description:
            'In the Cloudflare dashboard: Networking → Tunnels → your tunnel → Overview → Tunnel token.'
        },

        internetStates: {
          type: 'array',
          title: 'Run the tunnel when the internet status is',
          description:
            'The tunnel is stopped in every other status. The status comes from a plugin such as signalk-internet (path: network.internet.state).',

          uniqueItems: true,
          minItems: 1,

          items: {
            type: 'string',
            enum: [...KNOWN_INTERNET_STATES, OTHER_STATES],
            enumNames: [
              'Online',
              'Metered (limited or expensive data)',
              'Captive portal (login page, no internet access yet)',
              'Offline',
              'Unknown (no status or any other value)'
            ]
          },

          default: ['online']
        }
      }
    },

    uiSchema: {
      token: {
        'ui:widget': 'password'
      },

      internetStates: {
        'ui:widget': 'checkboxes'
      }
    },

    start(options) {
      stopping = false;
      config = options || {};
      tunnelRunning = null;
      retryDelayMs = RETRY_MIN_MS;
      manager = null;
      currentState = null;
      unsubscribes = [];

      const token =
        typeof config.token === 'string'
          ? config.token.trim()
          : '';

      if (!token) {
        app.setPluginError(
          'Please enter the Cloudflare Tunnel token first.'
        );
        return;
      }

      if (
        !app.subscriptionmanager ||
        typeof app.subscriptionmanager.subscribe !== 'function'
      ) {
        app.setPluginError(
          'The Signal K subscription manager is not available.'
        );
        return;
      }

      app.setPluginStatus('Reading internet status …');

      app.subscriptionmanager.subscribe(
        {
          context: 'vessels.self',
          subscribe: [
            {
              path: INTERNET_STATE_PATH,
              period: 1000
            }
          ]
        },
        unsubscribes,
        error => {
          if (!stopping) {
            app.setPluginError(
              `Subscribing to the internet status failed: ${error}`
            );
          }
        },
        handleDelta
      );

      updateTimer = setInterval(
        () => enqueueOperation(applyPendingUpdate),
        UPDATE_POLL_MS
      );

      // Take the initial value from the Signal K data model.
      // Without a status the tunnel stays stopped unless "Unknown" is selected.
      updateInternetState(
        typeof app.getSelfPath === 'function'
          ? app.getSelfPath(`${INTERNET_STATE_PATH}.value`)
          : null
      );
    },

    stop() {
      stopping = true;
      clearRetry();
      unregisterUpdates();

      unsubscribes.forEach(unsubscribe => {
        try {
          unsubscribe();
        } catch (error) {
          app.debug(
            `Could not end subscription: ${error.message || error}`
          );
        }
      });

      unsubscribes = [];

      enqueueOperation(async () => {
        const containerManager =
          manager || globalThis.__signalk_containerManager;

        if (
          containerManager &&
          typeof containerManager.stop === 'function'
        ) {
          await containerManager.stop(CONTAINER_NAME);
        }

        tunnelRunning = false;
      });
    }
  };
};
