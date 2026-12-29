# AmneziaWG Easy

Run an AmneziaWG server in Docker and manage VPN clients from a web dashboard.

<p align="center">
  <img src="./assets/screenshot.png" width="802" alt="Client dashboard after sign-in"/>
</p>

## Features

* All-in-one: AmneziaWG 1.x, 2.0, and 3.1 + Web UI.
* Easy installation, simple to use.
* List, create, edit, delete, enable & disable clients.
* Show a client's QR code.
* Download a client's configuration file.
* Statistics for which clients are connected.
* Tx/Rx charts for each connected client.
* Gravatar support or random avatars.
* Automatic Light / Dark Mode
* Multilanguage Support
* [Standalone sign-in page and password-protected dashboard](#web-ui-and-api-access)
* Traffic Stats (default off)
* One Time Links (default off)
* Client Expiry (default off)
* [Prometheus metrics](#prometheus-metrics) with configurable access and a dedicated port

### Features added in this fork

* Support latest version of amneziawg by building from source
* Removed iptables-legacy
* Added firewall rules to prevent access to LAN (feel free to remove them with WG_POST_UP)
* Updated node version
* Latest golang version
* Fully transparent docker image build in ghcr.io

## Requirements

* A host with Docker installed.

## Installation

### 1. Install Docker

If you haven't installed Docker yet, install it by running:

```bash
curl -sSL https://get.docker.com | sh
sudo usermod -aG docker $(whoami)
exit
```

And log in again.

### 2. Run AmneziaWG Easy

First [generate a bcrypt hash](./How_to_generate_an_bcrypt_hash.md). Replace
`YOUR_SERVER_IP` with your public IP or DNS name and `YOUR_ADMIN_PASSWORD_HASH`
with the full hash. Keep the single quotes around the hash.

**The Web UI requires a valid bcrypt hash by default.** Replace the placeholder
before starting the container. A missing, empty or malformed hash leaves the
dashboard and API offline. The VPN and independently configured Prometheus
server can still run. See [Web UI and API access](#web-ui-and-api-access).

```bash
docker run -d \
  --name=amnezia-wg-easy \
  -e LANG=en \
  -e WG_HOST=YOUR_SERVER_IP \
  -e PASSWORD_HASH='YOUR_ADMIN_PASSWORD_HASH' \
  -e PORT=51821 \
  -e WG_PORT=51820 \
  -e AWG_PROTOCOL_VERSION=3 \
  -e RANDOM_TRAILERS=1 \
  -e DISABLE_COOKIES=1 \
  -v ~/.amnezia-wg-easy:/etc/amnezia/amneziawg/ \
  -p 51820:51820/udp \
  -p 51821:51821/tcp \
  --cap-add=NET_ADMIN \
  --cap-add=SYS_MODULE \
  --sysctl="net.ipv4.conf.all.src_valid_mark=1" \
  --sysctl="net.ipv4.ip_forward=1" \
  --device=/dev/net/tun:/dev/net/tun \
  --restart unless-stopped \
  ghcr.io/wowly/amnezia-wg-easy
```

The example stores configuration files in `~/.amnezia-wg-easy`. With
[Docker Compose](./docker-compose.yml), replace the placeholders in `.env`
before starting the service. Compose stores configuration files in `./config`.

The root `npm start` and `npm run sudostart` scripts pass the exported
`PASSWORD_HASH` and `DISABLE_AUTH` environment variables to Docker. When
running from `src/`, `npm run serve-with-password` uses the exported
`PASSWORD_HASH` and forces `DISABLE_AUTH=false`.

The Web UI serves HTTP on TCP port `51821` by default. Both examples publish
this port on all host interfaces. Restrict access to a trusted network or use
an HTTPS reverse proxy and block direct external access to the HTTP port.

The run examples and supplied `.env` enable AmneziaWG 3.1 with random trailers
and disabled cookie replies. **Disabling cookies also disables the built-in
handshake-flood protection under load.** See the [3.1 option details below](#amneziawg-31-options).

## Web UI and API access

At startup the server checks the format of `PASSWORD_HASH` before opening
the Web UI port. The same port serves the management API and client
download links. If it stays closed, check the container logs for
`Web UI and API disabled`, correct the settings and recreate the container.
The log identifies the setting without printing its value.

| `PASSWORD_HASH` | `DISABLE_AUTH` | Web UI and API |
| --- | --- | --- |
| Valid bcrypt hash | Any value | Password required |
| Missing or empty | Unset or any value except `true` | Port closed |
| Missing or empty | `true` | Open without authentication |
| Malformed, including the example placeholder | Any value | Port closed |

For intentional passwordless access on a trusted network, replace the
existing assignments in `.env` with the following lines.

```dotenv
PASSWORD_HASH=
DISABLE_AUTH=true
```

**Anyone who can reach this port can then manage VPN clients and download
backups containing private keys.** This setting does not change Prometheus
access. To restore authentication, set a valid hash and remove `DISABLE_AUTH`
or set it to `false`.

With a valid `PASSWORD_HASH`, open `/` or `/index.html` to sign in. The server
returns a standalone form with no product name, dashboard assets or external
requests. `LANG` selects the language, including the incorrect password message.
English is the default.

| Request without a session or API credentials | Response with `PASSWORD_HASH` set |
| --- | --- |
| `GET /` or `GET /index.html` | `200` with the sign-in form |
| `POST /` | `303` back to the dashboard on success, `401` with the form on failure |
| Dashboard scripts, stylesheets, logos, icons and manifest | `404` |
| `POST /api/session` | `200` with a session cookie on success, `401` on failure |
| Other `/api/*` requests, including `GET /api/session` and `GET /api/release` | `401` |

After sign-in the browser loads the dashboard and its assets. **Remember me**
appears when `MAX_AGE` is positive. Selecting it sets the cookie lifetime in
minutes. Otherwise the browser receives a session cookie. **Logout** invalidates
the session and reloads the sign-in page. Restarting the server clears all
sessions, including remembered ones.

API clients can send `{"password":"<password>","remember":false}` as JSON to
`POST /api/session`, reuse the returned cookie and sign out with
`DELETE /api/session`. Existing integrations can also send the admin password
directly in the `Authorization` header for protected API requests. This header
does not grant access to dashboard files or Prometheus metrics.

If `WG_ENABLE_ONE_TIME_LINKS=true`, anyone with a valid `/cnf/<token>` link
can download that client's configuration without signing in. Treat the URL
as a secret. Links start with a five-minute lifetime. After a download, the
server sets expiry to ten seconds later. Cleanup runs once a minute, so a
link can still work after the first download or the stated expiry time.

## Prometheus metrics

**Metrics are off by default.** Only `ENABLE_PROMETHEUS_METRICS=true` can
start the metrics server. Leaving it unset, empty or `false` keeps the
listener closed even if you set a port, a password or public access.

Metrics use a dedicated HTTP port (`9091` by default). It serves only
`GET /metrics` (Prometheus text) and `GET /metrics/json` (JSON). The dashboard
port, when running, returns `404` for both paths, even after sign-in. The metrics
server ignores dashboard cookies, `DISABLE_AUTH` and `PASSWORD_HASH`. Signing in or out has no
effect on metric collection.

| `ENABLE_PROMETHEUS_METRICS` | `PROMETHEUS_METRICS_PASSWORD` | `PROMETHEUS_ALLOW_PUBLIC` | Result |
| --- | --- | --- | --- |
| Unset or any value except `true` | Any | Any | No metrics listener |
| `true` | Unset or empty | `false` (default) | No metrics listener. The server logs a warning. |
| `true` | Unset or empty | `true` | Anonymous access |
| `true` | Set | Any | Basic Auth required. Missing or invalid credentials return `401`. |

### Public metrics with a password-protected dashboard

Keep your dashboard's `PASSWORD_HASH`, leave `PROMETHEUS_METRICS_PASSWORD`
unset and add these settings to `.env`. Recreate the container after editing.

```dotenv
ENABLE_PROMETHEUS_METRICS=true
PROMETHEUS_ALLOW_PUBLIC=true
PROMETHEUS_PORT=9091
```

Prometheus can now scrape `/metrics` on port `9091` without `basic_auth`.
**Anyone who can reach public metrics can identify WireGuard.** The text
endpoint also exposes client names, IP addresses, traffic and handshake
times. Restrict network access to your monitoring system.

### Choosing the metrics port

Set `PROMETHEUS_PORT` to an integer from 1 to 65535 distinct from `PORT`
(the dashboard port, default `51821`). With metrics enabled, an invalid
or conflicting port causes a startup error. Both listeners bind to
`WEBUI_HOST`.

With Docker Compose, a scraper on the same Compose network can use
`amnezia-wg-easy:9091` directly. For a scraper on the Docker host, uncomment
the optional port mapping in [docker-compose.yml](./docker-compose.yml).
With `docker run`, add `-p 127.0.0.1:9091:9091/tcp` to publish the default
port on the host's loopback interface. Adjust both port numbers if you
choose another port.

### Basic Auth for Prometheus

Set `ENABLE_PROMETHEUS_METRICS=true` and [generate a separate bcrypt hash](./How_to_generate_an_bcrypt_hash.md)
for `PROMETHEUS_METRICS_PASSWORD`. This hash takes precedence over
`PROMETHEUS_ALLOW_PUBLIC=true`. Configure Prometheus with the original
metrics password in a file it can read. The server checks only the Basic
Auth password. This example assumes an HTTPS reverse proxy forwarding
`metrics.example.com` to the metrics port.

```yaml
scrape_configs:
  - job_name: amneziawg
    scheme: https
    metrics_path: /metrics
    static_configs:
      - targets: ["metrics.example.com:443"]
    basic_auth:
      username: prometheus
      password_file: /etc/prometheus/secrets/metrics_password
```

See the [Prometheus configuration reference](https://prometheus.io/docs/prometheus/latest/configuration/configuration/)
and [Grafana dashboard](https://grafana.com/grafana/dashboards/21733-wireguard/).

## Options

These options can be configured by setting environment variables using `-e KEY="VALUE"` in the `docker run` command.

| Env                           | Default           | Example                        | Description                                                                                                                                                                                                              |
|-------------------------------|-------------------|--------------------------------|--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `AWG_PROTOCOL_VERSION`        | Saved version / `2` | `3`                          | Select `1`, `2`, or `3` (AmneziaWG 3.1). Explicitly setting it also migrates an existing installation; see below. |
| `PORT`                        | `51821`           | `6789`                         | TCP port for Web UI.                                                                                                                                                                                                     |
| `WEBUI_HOST`                  | `0.0.0.0`         | `localhost`                    | Bind address for the Web UI and the dedicated metrics listener. |
| `PASSWORD_HASH`               | Unset             | `$2b$12$…`                    | [Bcrypt hash](./How_to_generate_an_bcrypt_hash.md) required by default for the [dashboard and API](#web-ui-and-api-access). A malformed value disables the web listener. |
| `DISABLE_AUTH`                | `false`           | `true`                         | Only the exact value `true` allows passwordless access, and only when `PASSWORD_HASH` is empty or absent. |
| `WG_HOST`                     | -                 | `vpn.myserver.com`             | The public hostname of your VPN server.                                                                                                                                                                                  |
| `WG_DEVICE`                   | `eth0`            | `ens6f0`                       | Ethernet device the wireguard traffic should be forwarded through.                                                                                                                                                       |
| `WG_PORT`                     | `51820`           | `12345`                        | The public UDP port of your VPN server. WireGuard will listen on that (othwise default) inside the Docker container.                                                                                                     |
| `WG_CONFIG_PORT`              | `51820`           | `12345`                        | The UDP port used on [Home Assistant Plugin](https://github.com/adriy-be/homeassistant-addons-jdeath/tree/main/wgeasy)                                                                                                   |
| `WG_MTU`                      | `null`            | `1420`                         | The MTU the clients will use. Server uses default WG MTU.                                                                                                                                                                |
| `WG_PERSISTENT_KEEPALIVE`     | `0`               | `25`                           | Value in seconds to keep the "connection" open. If this value is 0, then connections won't be kept alive.                                                                                                                |
| `WG_DEFAULT_ADDRESS`          | `10.8.0.x`        | `10.6.0.x`                     | Clients IP address range.                                                                                                                                                                                                |
| `WG_DEFAULT_DNS`              | `1.1.1.1`         | `8.8.8.8, 8.8.4.4`             | DNS server clients will use. If set to blank value, clients will not use any DNS.                                                                                                                                        |
| `WG_ALLOWED_IPS`              | `0.0.0.0/0, ::/0` | `192.168.15.0/24, 10.0.1.0/24` | Allowed IPs clients will use.                                                                                                                                                                                            |
| `WG_PRE_UP`                   | `...`             | -                              | See [config.js](https://github.com/wg-easy/wg-easy/blob/master/src/config.js#L19) for the default value.                                                                                                                 |
| `WG_POST_UP`                  | `...`             | `iptables ...`                 | See [config.js](https://github.com/wg-easy/wg-easy/blob/master/src/config.js#L20) for the default value.                                                                                                                 |
| `WG_PRE_DOWN`                 | `...`             | -                              | See [config.js](https://github.com/wg-easy/wg-easy/blob/master/src/config.js#L27) for the default value.                                                                                                                 |
| `WG_POST_DOWN`                | `...`             | `iptables ...`                 | See [config.js](https://github.com/wg-easy/wg-easy/blob/master/src/config.js#L28) for the default value.                                                                                                                 |
| `WG_ENABLE_EXPIRES_TIME`      | `false`           | `true`                         | Enable expire time for clients                                                                                                                                                                                           |
| `LANG`                        | `en`              | `de`                           | Web UI language (Supports: en, ua, ru, tr, no, pl, fr, de, ca, es, ko, vi, nl, is, pt, chs, cht, it, th, hi).                                                                                                            |
| `UI_TRAFFIC_STATS`            | `false`           | `true`                         | Enable detailed RX / TX client stats in Web UI                                                                                                                                                                           |
| `UI_CHART_TYPE`               | `0`               | `1`                            | UI_CHART_TYPE=0 # Charts disabled, UI_CHART_TYPE=1 # Line chart, UI_CHART_TYPE=2 # Area chart, UI_CHART_TYPE=3 # Bar chart                                                                                               |
| `DICEBEAR_TYPE`               | `false`           | `bottts`                       | see [dicebear types](https://www.dicebear.com/styles/)                                                                                                                                                                   |
| `USE_GRAVATAR`                | `false`           | `true`                         | Use or not GRAVATAR service                                                                                                                                                                                              |
| `WG_ENABLE_ONE_TIME_LINKS`    | `false`           | `true`                         | Allow short-lived client configuration links without a dashboard session. Cleanup runs every minute. |
| `MAX_AGE`                     | `0`               | `1440`                         | Cookie lifetime in minutes when **Remember me** is selected. `0` hides the checkbox. |
| `UI_ENABLE_SORT_CLIENTS`      | `false`           | `true`                         | Enable UI sort clients by name                                                                                                                                                                                           |
| `ENABLE_PROMETHEUS_METRICS`   | `false`           | `true`                         | Enable [Prometheus metrics](#prometheus-metrics) at `/metrics` and `/metrics/json`. |
| `PROMETHEUS_PORT`             | `9091`            | `9100`                         | Dedicated TCP port for metrics. Must differ from `PORT` when metrics are enabled. |
| `PROMETHEUS_ALLOW_PUBLIC`     | `false`           | `true`                         | Set to `true` to allow anonymous access when the metrics password is unset. Does not enable the metrics server by itself. |
| `PROMETHEUS_METRICS_PASSWORD` | Unset             | `$2b$12$…`                    | Bcrypt hash for metrics Basic Auth. Takes precedence over `PROMETHEUS_ALLOW_PUBLIC`. |
| `JC`                          | `random`          | `5`                            | Junk packet count — number of packets with random data that are sent before the start of the session.                                                                                                                    |
| `JMIN`                        | `50`              | `25`                           | Junk packet minimum size — minimum packet size for Junk packet. That is, all randomly generated packets will have a size no smaller than Jmin.                                                                           |
| `JMAX`                        | `1000`            | `250`                          | Junk packet maximum size — maximum size for Junk packets.                                                                                                                                                                |
| `S1`                          | `random`          | `75`                           | Init packet junk size — the size of random data that will be added to the init packet, the size of which is initially fixed.                                                                                             |
| `S2`                          | `random`          | `75`                           | Response packet junk size — the size of random data that will be added to the response packet, the size of which is initially fixed.                                                                                     |
| `S3`                          | `random`          | `32`                           | Cookie reply packet padding used by AmneziaWG 2.0.                                                                                                                                                                       |
| `S4`                          | `random`          | `32`                           | Transport packet padding used by AmneziaWG 2.0.                                                                                                                                                                          |
| `H1`                          | `random`          | `1234567891`                   | Init packet magic header — the header of the first byte of the handshake. Must be < uint_max.                                                                                                                            |
| `H2`                          | `random`          | `1234567892`                   | Response packet magic header — header of the first byte of the handshake response. Must be < uint_max.                                                                                                                   |
| `H3`                          | `random`          | `1234567893`                   | Underload packet magic header — UnderLoad packet header. Must be < uint_max.                                                                                                                                             |
| `H4`                          | `random`          | `1234567894`                   | Transport packet magic header — header of the packet of the data packet. Must be < uint_max.                                                                                                                             |
| `I1` ... `I5`                | `<r random>`      | `<b 0x0102><r 16>`             | AmneziaWG 2.0 custom signature packet templates. Supported tags are `<b 0x...>`, `<r N>`, `<rd N>`, `<rc N>`, and `<t>`.                                                                                                  |

> If you change `WG_PORT`, make sure to also change the exposed port.

### AmneziaWG protocol version

Set `AWG_PROTOCOL_VERSION` in `.env` (loaded by Docker Compose) or pass it with
`docker run -e AWG_PROTOCOL_VERSION=3 -e RANDOM_TRAILERS=1 -e DISABLE_COOKIES=1 ...`:

| Value | Protocol |
| --- | --- |
| `1` | AmneziaWG 1.x: `Jc`, `Jmin`, `Jmax`, `S1`, `S2`, `H1`–`H4` |
| `2` | AmneziaWG 2.0: additionally `S3`, `S4`, `I1`–`I5` |
| `3` | AmneziaWG 3.1: additionally header protection, content padding, optional timing settings, random trailers, and optional cookie disabling |

Use `3`, not `3.1`. Other values, including an empty value, cause a startup error.
When omitted, new installations use version `2` and existing installations keep
their saved version, including legacy `wg0.json` files without `protocolVersion`.

To switch an existing installation to 3.1 with the example settings, add these
lines to `.env` and recreate
the container with `docker compose up -d --force-recreate`:

```dotenv
AWG_PROTOCOL_VERSION=3
RANDOM_TRAILERS=1
DISABLE_COOKIES=1
```

An explicit version applies to existing configurations too. Client records,
addresses, and WireGuard keys are preserved. Parameters specific to newer
versions are removed when downgrading. **After changing versions, download and
import updated configurations (or scan new QR codes) on all clients.** Version
3 requires clients supporting AmneziaWG 3.1. Back up `wg0.json` before migrating.
Downgrading to version 1 requires single integers in `H1`–`H4`, not ranges.

For version 3, a random 32-byte `HeaderProtectionKey` is generated once and saved
in `wg0.json`. The same key is included in server, download, and QR configurations
and survives container restarts. Existing `S1`–`S4` values below 12 are raised to
12 during migration; explicitly supplied ENV values below 12 are rejected.

The following optional ENV variables apply only to version 3. Explicit values
override saved values on startup; otherwise saved values are retained.

| Variable | Default for a new 3.1 configuration | Format |
| --- | --- | --- |
| `HEADER_PROTECTION_KEY` | Generated and persisted | Nonzero 32-byte base64 key |
| `CONTENT_PADDING_ADDITION` | `0-64` | Integer or inclusive range, e.g. `16-128` |
| `REKEY_AFTER_TIME` | Protocol default | Seconds, integer or range |
| `REKEY_TIMEOUT` | Protocol default | Seconds, integer or range |
| `REJECT_AFTER_TIME` | Protocol default | Seconds, integer or range |
| `KEEPALIVE_TIMEOUT` | Protocol default | Seconds, integer or range |
| `MAX_HANDSHAKE_ATTEMPTS` | Protocol default | Count, integer or range |
| `RANDOM_TRAILERS` | `0` (examples explicitly set `1`) | `0`, `1`, `off`, or `on` |
| `DISABLE_COOKIES` | `0` (examples explicitly set `1`) | `0`, `1`, `off`, or `on` |

### AmneziaWG 3.1 options

`RANDOM_TRAILERS=1` adds trailers of random length to vary packet sizes. It must
be enabled on both ends for handshake packets. The application writes
`RandomTrailers = 1` to the server configuration, downloaded client configurations,
and QR codes. **Reimport configurations on all clients after changing this
setting.** Clients must support AmneziaWG 3.1.

Upstream recommends using the same value for `S1`–`S4` with random trailers to
reduce the risk of misdetecting packet types; each value must be at least `12`
when header protection is enabled. With the default `CONTENT_PADDING_ADDITION=0-64`,
content padding takes priority for transport packets, so random trailers are
added only to handshake packets.

`DISABLE_COOKIES=1` disables WireGuard cookie replies, which can be used to
fingerprint a server during active probing. These are protocol cookies, not
browser cookies. **It also disables MAC2 checking and handshake rate limiting
under load, removing the built-in protection against handshake flooding.**
The application writes `DisableCookies = 1` to both server and exported client
configurations. Use `DISABLE_COOKIES=0` to keep that protection enabled.

Both settings are saved in `wg0.json`. Removing an ENV variable retains its saved
value. To disable a setting, explicitly set `RANDOM_TRAILERS=0` or
`DISABLE_COOKIES=0` and recreate the container. Neither option is required just
to run AmneziaWG 3.1.

Numeric values and range endpoints above are limited to `0`–`65535` by the
bundled `amneziawg-tools`. `WG_PERSISTENT_KEEPALIVE` also accepts a range with
version 3. The Dockerfile already pins 3.1-compatible tools and userspace engine.
See the [upstream protocol documentation](https://github.com/amnezia-vpn/amneziawg-go/tree/v3.1.20261116#configuration)
for parameter semantics.

## Backup and restore

Use **Backup** in the dashboard to download `wg0.json`. Store the file securely.
It contains the server private key and may contain client private keys and
pre-shared keys. **Restore** replaces the entire client list and server settings
from the file. Save a current backup first. Keep the same `WG_DEFAULT_ADDRESS`
and check any explicit [protocol overrides](#amneziawg-protocol-version) before
restoring. The environment still supplies the host, ports and network hooks.

The management API uses `GET /api/wireguard/backup` and
`PUT /api/wireguard/restore`. Send `Content-Type: application/json` and a JSON
object with the backup text in the `file` string. The **5 MiB limit** covers
the entire encoded request, including JSON escaping. The server checks both
the declared length and the incoming bytes. Invalid data returns `400`,
oversized requests return `413`, and unsupported content types return `415`.

The same checks run at startup and on changes. Legacy 1.x backups without
`protocolVersion` and backups from 2.0 and 3.1 are supported. Unknown fields,
invalid dates, invalid keys and incompatible protocol settings are rejected
before migration. Keys must be nonzero 32-byte values in canonical Base64.
Client names must contain non-whitespace text, fit within 128 UTF-16 code units and
exclude control characters and line breaks. IDs may contain ASCII letters,
digits, underscores and hyphens. Each client, including disabled clients,
needs a unique public key and a unique IPv4 address from `.2` through `.254`
in the configured `/24`. The server uses `.1`. For expiration dates use
`YYYY-MM-DD` (end of day UTC) or clear the date for permanent access.

### Storage and recovery

Use one application instance per writable configuration directory. The volume
must support file permissions, hard links and renames within the directory.
The application enforces `0600` on `wg0.json` and `wg0.conf` and rejects
symbolic links. It serializes changes, verifies both staged files and runs
`wg-quick strip` before replacing either file. On a failed update it restores
the previous files. If the update reached the VPN interface, the application
also reapplies the live configuration captured before the update. API readers
see the last successful configuration throughout.

If the process stops during replacement, startup uses the protected
`.wg0-transaction` directory to recover the previous pair. If rollback itself
fails, check storage space and permissions, preserve that directory and
restart the service. Verify client connectivity after recovery. If the saved
JSON is invalid or missing while `wg0.conf` exists, startup stops. Restore a
known-good `wg0.json` with the service stopped and start it again.

## Updating

**Before upgrading**, download a backup and check the
[storage and validation requirements](#backup-and-restore). For a software
rollback, stop the service and restore the pre-upgrade configuration directory
and environment with the previous image.

**Upgrading a passwordless installation:** the Web UI now stays offline by
default without a valid `PASSWORD_HASH`. Before updating, [generate a hash](./How_to_generate_an_bcrypt_hash.md)
or explicitly [enable passwordless access](#web-ui-and-api-access). Existing
valid hashes continue to work. A running VPN does not confirm that the Web UI
started.

Before upgrading a password-protected installation, check any integrations
that read settings or poll `GET /api/session` anonymously. They now receive
`401`. If you previously collected metrics on the Web UI port, move the
scrape target to `PROMETHEUS_PORT` (default `9091`). Set
`ENABLE_PROMETHEUS_METRICS=true` and configure [Basic Auth](#basic-auth-for-prometheus)
or explicitly allow [public metrics](#public-metrics-with-a-password-protected-dashboard).

To update to the latest version, simply run:

```bash
docker stop amnezia-wg-easy
docker rm amnezia-wg-easy
docker pull ghcr.io/wowly/amnezia-wg-easy
```

And then run the `docker run -d \ ...` command above again.

## Thanks

Based on [wg-easy](https://github.com/wg-easy/wg-easy) by Emile Nijssen.  
Use integrations with AmneziaWg from [amnezia-wg-easy](https://github.com/spcfox/amnezia-wg-easy) by Viktor Yudov.
