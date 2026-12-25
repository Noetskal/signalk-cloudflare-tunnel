# Cloudflare Tunnel for Signal K

This Signal K plugin runs a [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) in a container and starts or stops it depending on the internet status of your boat. For example, the tunnel can run only while you are online, so it does not use up data on a metered connection.

This is a private project and not affiliated with Cloudflare.

## Requirements

- Signal K Server with Docker or Podman on the same machine
- [signalk-container](https://github.com/dirkwa/signalk-container) 1.6.0 or later, installed and enabled. Current versions require Node.js 22 or later.
- A plugin that publishes `network.internet.state`, for example [signalk-internet](https://github.com/meri-imperiumi/signalk-internet)
- A tunnel created in Cloudflare and its token

## Installation

In the Signal K configuration directory (usually `~/.signalk`):

```sh
npm install --allow-git=all github:Noetskal/signalk-cloudflare-tunnel
```

This requires `git`. npm 12 and later block packages from Git by default, which is why `--allow-git=all` is needed.

If Signal K runs in a container, run the command inside it. For a Podman container named `signalk-server`:

```sh
podman exec -w /home/node/.signalk signalk-server npm install --allow-git=all github:Noetskal/signalk-cloudflare-tunnel
```

Then restart the Signal K server and enable the plugin "Cloudflare Tunnel" in the plugin configuration. Run the same command again to update the plugin.

## Configuration

| Setting | Meaning |
| --- | --- |
| Tunnel token | In the Cloudflare dashboard: Networking → Tunnels → your tunnel → Overview → Tunnel token |
| Run the tunnel when the internet status is | Statuses in which the tunnel runs. Default: only "Online" |

### Internet status

signalk-internet publishes these values:

| Value | Meaning |
| --- | --- |
| `online` | Internet is available |
| `metered` | Internet is available, but data is limited or expensive |
| `captive` | A login page, for example of a marina Wi-Fi, blocks internet access |
| `offline` | No internet |
| no value | signalk-internet is not running or has not checked the connection yet |

"Unknown" in the settings covers a missing status and any value not listed here.

### Service URL in Cloudflare

The tunnel runs in its own container, where `localhost` is that container and not Signal K. If Signal K runs directly on the host, use this service URL in Cloudflare:

```text
http://host.containers.internal:3000
```

Change the port if your server uses a different one. If Signal K itself runs in a container, the address depends on its network and port settings.

## Behavior

- When the internet status changes, the tunnel is started or stopped according to your selection.
- If there is no status yet at startup, the tunnel stays off or is stopped, unless "Unknown" is selected.
- If starting or stopping fails, the plugin tries again after 30 seconds. The delay grows up to 5 minutes.
- Disabling the plugin stops the container.

### Automatic updates

The plugin uses `cloudflare/cloudflared:latest` and registers the container with the update check of signalk-container. When a new image is found, the plugin recreates the container within about 10 minutes. The tunnel is briefly interrupted.

- Set how often to check with "Update check interval" in signalk-container (default: 24 hours).
- If you turn off "Background update checks" there, updates are only applied when the tunnel starts or after a manual check.
- The plugin does not update a running tunnel while the status is `metered`, `captive` or `offline`. signalk-container pauses its automatic check in these statuses from version 1.38.0.

## Security

- The tunnel can make your Signal K server reachable from the internet. Enable security in Signal K and, if possible, also protect access with [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/).
- The token is stored in plain text in the plugin configuration and in the environment variables of the container. Check backups and the output of `docker inspect` or `podman inspect` before sharing them.
- If the token has been exposed, [rotate it in Cloudflare](https://developers.cloudflare.com/tunnel/reference/tunnel-tokens/).

## Development

```sh
npm test
```

The tests simulate the container manager and need neither Docker nor a real tunnel.

## License

[MIT](LICENSE)
