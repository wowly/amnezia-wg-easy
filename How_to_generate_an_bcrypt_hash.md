# Generate a bcrypt password hash

Use the bundled `wgpw` helper to generate `PASSWORD_HASH` for the
[Web UI and API](./README.md#web-ui-and-api-access). To require
[Basic Auth for Prometheus](./README.md#basic-auth-for-prometheus), run it
again with a different password to generate `PROMETHEUS_METRICS_PASSWORD`.
Leave that variable unset for [public metrics](./README.md#public-metrics-with-a-password-protected-dashboard).
Setting a metrics password overrides `PROMETHEUS_ALLOW_PUBLIC=true`.
Metrics are disabled by default and use a [dedicated port](./README.md#choosing-the-metrics-port)
independent of dashboard sessions.

## Generate the hash

Run the helper interactively so the password stays out of your shell history.

```bash
docker run --rm -it ghcr.io/wowly/amnezia-wg-easy wgpw
```

Enter the password at the hidden prompt. The helper prints one assignment
in the following format. The example is abbreviated. Copy the full line
from your terminal.

```dotenv
PASSWORD_HASH='$2b$12$…'
```

Keep the original password for signing in. The server checks the format of
`PASSWORD_HASH` at startup. It accepts complete 60-character bcrypt hashes
with a `$2a$`, `$2b$` or `$2y$` prefix and a two-digit cost from `04` to `31`.
The helper uses cost `12`. A successful format check cannot confirm which
password you used.

By default, a missing or empty hash leaves the Web UI and API offline.
A malformed hash, including the abbreviated example above, always keeps
the web port closed. See [Web UI and API access](./README.md#web-ui-and-api-access)
for the explicit passwordless option and recovery steps.

## Docker Compose

The supplied [Compose file](./docker-compose.yml) reads `.env` via `env_file`.

1. Replace the existing `PASSWORD_HASH` line in `.env` with the helper's output.
2. For separate metrics credentials, set `ENABLE_PROMETHEUS_METRICS=true`.
   Paste the second assignment on a new line and change only its name to
   `PROMETHEUS_METRICS_PASSWORD`.
3. Recreate the container to load the updated values. Existing dashboard
   sessions end when the server restarts.

Keep the single quotes and each `$` exactly as printed. Compose reads
[single-quoted values literally](https://docs.docker.com/compose/how-tos/environment-variables/variable-interpolation/).
The repository tracks `.env`, so keep deployment-specific values out of commits.

## Docker run

In the [installation command](./README.md#2-run-amneziawg-easy), replace the
entire `PASSWORD_HASH='YOUR_ADMIN_PASSWORD_HASH'` assignment after `-e` with
the helper's output. Keep the single quotes to preserve the dollar signs.

To enable metrics with a separate password, add the following arguments
before the image name. Substitute the full second hash.

```bash
-e ENABLE_PROMETHEUS_METRICS=true \
-e PROMETHEUS_PORT=9091 \
-e PROMETHEUS_METRICS_PASSWORD='$2b$12$…' \
```

Configure the Prometheus client with the original metrics password in
`basic_auth.password_file`. Only the server uses the bcrypt hash.
