'use strict';

const PLUGIN_ID = 'signalk-cloudflare-tunnel';
const CONTAINER_NAME = 'cloudflare-tunnel';
const IMAGE = 'cloudflare/cloudflared';
const IMAGE_TAG = 'latest';
const RELEASES_REPO = 'cloudflare/cloudflared';
const INTERNET_STATE_PATH = 'network.internet.state';
const VALID_INTERNET_STATES = ['online', 'metered', 'offline'];
const RETRY_MIN_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
// Liest nur das letzte Prüfergebnis von signalk-container, ohne Netzzugriff.
const UPDATE_POLL_MS = 10 * 60 * 1000;
// Bei diesen Statuswerten wird kein neues Image geladen.
const NO_UPDATE_STATES = ['metered', 'offline', 'captive'];

module.exports = function cloudflareTunnelPlugin(app) {
  let stopping = false;
  let config = {};
  let currentState = null;
  let manager = null;
  let unsubscribes = [];
  let operationQueue = Promise.resolve();
  // null = unbekannt: Der Container kann aus einem früheren Lauf noch aktiv sein.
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
      'signalk-container wurde nicht gefunden. Bitte installieren und aktivieren.'
    );
  }

  function selectedStates() {
    return Array.isArray(config.internetStates)
      ? config.internetStates.filter(state =>
        VALID_INTERNET_STATES.includes(state) || state === '*'
      )
      : ['online'];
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

    // signalk-container kann inzwischen neu gestartet worden sein.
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
        throw new Error('Kein Docker-/Podman-Container-Runtime verfügbar.');
      }

      if (typeof manager.ensureRunning !== 'function') {
        throw new Error(
          'ensureRunning() wird von der installierten signalk-container-Version nicht unterstützt.'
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

  // Meldet den Container bei der Update-Prüfung von signalk-container an.
  // Updates sind optional: Ein Fehler hier darf den Tunnel nicht stören.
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
        `signalk-cloudflare-tunnel: Update-Prüfung nicht verfügbar: ${error.message || error}`
      );
    }
  }

  function unregisterUpdates() {
    clearInterval(updateTimer);
    updateTimer = null;

    try {
      updatesManager?.updates.unregister(PLUGIN_ID);
    } catch (error) {
      app.debug(`Update-Abmeldung fehlgeschlagen: ${error.message || error}`);
    }

    updatesManager = null;
  }

  // signalk-container erkennt neue Images nur, das Anwenden ist Sache des Plugins.
  async function applyPendingUpdate() {
    if (
      stopping ||
      tunnelRunning !== true ||
      NO_UPDATE_STATES.includes(currentState)
    ) return;

    const containerManager = globalThis.__signalk_containerManager;

    if (!containerManager) return;

    // Nach einem Neustart von signalk-container ist die Anmeldung verloren.
    if (containerManager !== updatesManager) {
      manager = containerManager;
      registerUpdates(containerManager);
      return;
    }

    const result = containerManager.updates.getLastResult(PLUGIN_ID);

    // Nur ein frisches Ergebnis zählt, "offline" und "error" sind es nicht.
    if (!result?.updateAvailable || result.reason !== 'digest-drift') return;

    app.setPluginStatus('Neue cloudflared-Version – aktualisiere Container …');

    // Schlägt der Aufruf fehl, ist der Containerzustand offen.
    tunnelRunning = null;
    await ensureTunnelContainer(containerManager);
    setTunnelRunning(true);

    // Sonst bliebe das alte Ergebnis bis zur nächsten planmäßigen Prüfung stehen.
    try {
      await containerManager.updates.checkOne(PLUGIN_ID);
    } catch (error) {
      app.debug(`Update-Prüfung fehlgeschlagen: ${error.message || error}`);
    }

    if (!stopping) {
      app.setPluginStatus(
        `Cloudflare Tunnel aktiv (Internetstatus: ${currentState}).`
      );
    }
  }

  async function reconcileTunnel() {
    if (stopping) return;

    const states = selectedStates();

    const shouldRun =
      states.includes(currentState) ||
      (states.includes('*') && !VALID_INTERNET_STATES.includes(currentState));

    // Tunnel starten
    if (shouldRun) {
      if (tunnelRunning === true) return;

      app.setPluginStatus(
        `Internetstatus „${currentState}“ erlaubt – starte Cloudflare Tunnel …`
      );

      const containerManager = await getManager();

      if (!containerManager || stopping) return;

      // Schlägt der Aufruf fehl, ist der Containerzustand offen.
      tunnelRunning = null;
      await ensureTunnelContainer(containerManager);

      setTunnelRunning(true);
      if (!stopping) registerUpdates(containerManager);

      if (!stopping) {
        app.setPluginStatus(
          `Cloudflare Tunnel aktiv (Internetstatus: ${currentState}).`
        );
      }

      return;
    }

    // Tunnel stoppen, auch wenn der Container noch aus einem früheren Lauf stammt
    if (tunnelRunning !== false) {
      const containerManager = await getManager();

      if (!containerManager || stopping) return;

      if (typeof containerManager.stop === 'function') {
        app.setPluginStatus(
          `Internetstatus „${currentState || 'unbekannt'}“ nicht erlaubt – stoppe Cloudflare Tunnel …`
        );

        // Schlägt der Aufruf fehl, ist der Containerzustand offen.
        tunnelRunning = null;
        await containerManager.stop(CONTAINER_NAME);
      }

      setTunnelRunning(false);
    }

    if (!stopping) {
      app.setPluginStatus(
        `Cloudflare Tunnel deaktiviert (Internetstatus: ${currentState || 'unbekannt'}).`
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
      'Verwaltet cloudflared als Managed Container über signalk-container und steuert ihn anhand des Internetstatus.',

    schema: {
      type: 'object',
      required: ['token'],

      properties: {
        token: {
          type: 'string',
          title: 'Tunnel Token',
          description:
            'Token aus Cloudflare Zero Trust → Networks → Tunnels → dein Tunnel.'
        },

        internetStates: {
          type: 'array',
          title: 'Tunnel aktivieren bei Internetstatus',
          description:
            'Der Tunnel läuft nur, wenn network.internet.state einen der ausgewählten Werte hat.',

          uniqueItems: true,

          items: {
            type: 'string',
            enum: [
              'online',
              'metered',
              'offline',
              '*'
            ],
            enumNames: [
              'Online',
              'Metered',
              'Offline',
              'Alle anderen Statuswerte'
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
          'Bitte zuerst den Cloudflare Tunnel-Token eintragen.'
        );
        return;
      }

      if (
        !app.subscriptionmanager ||
        typeof app.subscriptionmanager.subscribe !== 'function'
      ) {
        app.setPluginError(
          'Signal-K Subscription Manager ist nicht verfügbar.'
        );
        return;
      }

      app.setPluginStatus('Lese Internetstatus …');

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
              `Internetstatus-Abonnement fehlgeschlagen: ${error}`
            );
          }
        },
        handleDelta
      );

      updateTimer = setInterval(
        () => enqueueOperation(applyPendingUpdate),
        UPDATE_POLL_MS
      );

      // Initialwert aus dem Signal-K-Datenmodell übernehmen.
      // Ohne Status bleibt der Tunnel deaktiviert.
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
            `Subscription konnte nicht beendet werden: ${error.message || error}`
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