'use strict';

const CONTAINER_NAME = 'cloudflare-tunnel';
const IMAGE = 'cloudflare/cloudflared';

module.exports = function cloudflareTunnelPlugin(app) {
  let stopping = false;

  async function waitForManager(timeoutMs = 30000) {
    const started = Date.now();
    while (!stopping && Date.now() - started < timeoutMs) {
      const manager = globalThis.__signalk_containerManager;
      if (manager) return manager;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('signalk-container wurde nicht gefunden. Bitte installieren und aktivieren.');
  }

  async function run(config) {
    const token = typeof config.token === 'string' ? config.token.trim() : '';
    if (!token) {
      app.setPluginError('Bitte zuerst den Cloudflare Tunnel-Token eintragen.');
      return;
    }

    app.setPluginStatus('Warte auf signalk-container …');
    const manager = await waitForManager();
    if (stopping) return;

    if (typeof manager.whenReady === 'function') await manager.whenReady();
    if (stopping) return;

    if (typeof manager.getRuntime !== 'function' || !manager.getRuntime()) {
      throw new Error('Kein Docker-/Podman-Container-Runtime verfügbar.');
    }
    if (typeof manager.ensureRunning !== 'function') {
      throw new Error('ensureRunning() wird von der installierten signalk-container-Version nicht unterstützt.');
    }

    app.setPluginStatus('Starte Cloudflare Tunnel …');
    await manager.ensureRunning(CONTAINER_NAME, {
      image: IMAGE,
      tag: 'latest',
      command: ['tunnel', '--no-autoupdate', 'run'],
      env: { TUNNEL_TOKEN: token },
      restart: 'unless-stopped',
      autoUpdateOnFloatingTag: true
    });

    if (!stopping) app.setPluginStatus('Cloudflare Tunnel-Container gestartet.');
  }

  return {
    id: 'signalk-cloudflare-tunnel',
    name: 'Cloudflare Tunnel',
    description: 'Verwaltet cloudflared als Managed Container über signalk-container.',
    schema: {
      type: 'object',
      required: ['token'],
      properties: {
        token: {
          type: 'string',
          title: 'Tunnel Token',
          description: 'Token aus Cloudflare Zero Trust → Networks → Tunnels → dein Tunnel.'
        }
      }
    },
    uiSchema: {
      token: { 'ui:widget': 'password' }
    },
    start(config) {
      stopping = false;
      run(config || {}).catch((error) => {
        if (!stopping) {
          const message = error && error.message ? error.message : String(error);
          app.setPluginError(`Cloudflare Tunnel: ${message}`);
          app.error(`signalk-cloudflare-tunnel: ${message}`);
        }
      });
    },
    stop() {
      stopping = true;
      const manager = globalThis.__signalk_containerManager;
      if (manager && typeof manager.stop === 'function') {
        manager.stop(CONTAINER_NAME).catch((error) => {
          app.debug(`Cloudflare Tunnel konnte nicht gestoppt werden: ${error.message || error}`);
        });
      }
    }
  };
};
