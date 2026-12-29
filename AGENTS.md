# AmneziaWG Easy

AmneziaWG Easy runs an AmneziaWG VPN server in Docker. Its web UI lets admins manage clients, monitor traffic, and share client configurations as files or QR codes.

## Upstream sources

The [Dockerfile](Dockerfile) pins both versions and clones the repositories into `/tools/` during the `awg_builder` stage.

- [amneziawg-go](https://github.com/amnezia-vpn/amneziawg-go) implements the VPN tunnel in userspace.
- [amneziawg-tools](https://github.com/amnezia-vpn/amneziawg-tools) provides `wg` and `wg-quick`.

## Development

- See the [README](README.md) for setup and [Compose](docker-compose.yml) for deployment.
- Use [root scripts](package.json) for Docker. Run [app scripts](src/package.json) from `src/`.
- Follow [EditorConfig](.editorconfig) and [ESLint](src/.eslintrc.json).

## Making changes

- Keep [environment settings](src/config.js) and [documented options](README.md#options) in sync.
- For protocol changes, check [AmneziaWG settings](src/lib/AmneziaConfig.js) and [config generation](src/lib/WireGuard.js). Preserve existing clients and keys.
- Update [API routes](src/lib/Server.js) and the [UI client](src/www/js/api.js) together.
- Edit [source CSS](src/www/src/css/app.css). Run `npm run buildcss` after changing styles or Tailwind classes and include the [generated CSS](src/www/css/app.css).

## Verification

- Run `npm test` and `npm run lint` from `src/` after code changes.
- Extend the [config tests](src/test/wireguard-config.test.js) for migrations and client exports. Use temporary configs and mock WireGuard commands.
