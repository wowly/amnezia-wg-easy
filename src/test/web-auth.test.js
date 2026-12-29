'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readdir } = require('node:fs/promises');
const { createServer, Server: HttpServer } = require('node:http');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const test = require('node:test');
const bcrypt = require('bcryptjs');
const { toNodeListener } = require('h3');

process.env.PASSWORD_HASH = bcrypt.hashSync('test-password', 4);
delete process.env.DISABLE_AUTH;
process.env.LANG = 'en';
process.env.MAX_AGE = '15';
process.env.PORT = '51821';
delete process.env.ENABLE_PROMETHEUS_METRICS;
process.env.WG_ENABLE_ONE_TIME_LINKS = 'true';
delete process.env.PROMETHEUS_PORT;
delete process.env.PROMETHEUS_ALLOW_PUBLIC;
delete process.env.PROMETHEUS_METRICS_PASSWORD;

const settings = require('../config');
const Server = require('../lib/Server');
const WireGuard = require('../services/WireGuard');
const messages = require('../www/js/i18n');

WireGuard.getClients = async () => [{ id: 'client', oneTimeLink: 'abcdef' }];
WireGuard.getClientConfiguration = async () => 'test configuration';
WireGuard.eraseOneTimeLink = async () => {};

const servers = [];
test.after(() => {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
});

async function listen(app) {
  const server = createServer(toNodeListener(app));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return (path, options) => fetch(base + path, { redirect: 'manual', ...options });
}

let request;
test.before(async () => {
  request = await listen(new Server().app);
});

async function checkGuest(path, status, options) {
  const response = await request(path, options);
  assert.equal(response.status, status, path);
  assert.match(response.headers.get('cache-control'), /no-store/, path);
  assert.equal(response.headers.get('set-cookie'), null, path);
  const body = await response.text();
  const markers = /amnezia|wireguard|wg-easy|\bawg\b|\bvpn\b|wg0|wg-enable/i;
  assert.doesNotMatch(JSON.stringify([...response.headers]), markers, path);
  assert.doesNotMatch(body, markers, path);
  return body;
}

test('only DISABLE_AUTH=true explicitly opts out of mandatory authentication', () => {
  assert.equal(settings.DISABLE_AUTH, false);
  for (const value of ['', 'false', '1', 'yes', 'TRUE', 'true']) {
    const result = spawnSync(process.execPath, ['-e', 'console.log(require("./config").DISABLE_AUTH)'], {
      cwd: join(__dirname, '..'),
      env: { ...process.env, DISABLE_AUTH: value },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), String(value === 'true'));
  }
});

test('missing or empty admin hash leaves the web port closed and VPN maintenance running', ({ mock }) => {
  const errors = mock.method(console, 'error', () => {});
  const listenCalls = mock.method(HttpServer.prototype, 'listen', () => {});
  // Keep the first maintenance run pending so it cannot schedule a timer.
  const maintenance = mock.method(WireGuard, 'cronJobEveryMinute', () => new Promise(() => {}));
  for (const hash of [undefined, '']) {
    const instance = new Server({ ...settings, PASSWORD_HASH: hash });
    assert.equal(instance.app, undefined);
    instance.start();
  }
  assert.equal(listenCalls.mock.callCount(), 0);
  assert.equal(maintenance.mock.callCount(), 2);
  assert.equal(errors.mock.callCount(), 2);
  assert.match(errors.mock.calls[0].arguments[0], /PASSWORD_HASH is missing or empty/);
});

test('a malformed admin hash never enables passwordless access or appears in logs', ({ mock }) => {
  const errors = mock.method(console, 'error', () => {});
  const hash = settings.PASSWORD_HASH;
  const invalidHashes = [
    'YOUR_ADMIN_PASSWORD_HASH', ' ', 'plain-text-secret', hash.slice(1), `${hash}\n`,
    `$2x${hash.slice(3)}`, hash.replace('$04$', '$03$'), hash.replace('$04$', '$32$'),
    `${hash.slice(0, -1)}!`, `${hash.slice(0, -1)}B`, `${hash.slice(0, 28)}B${hash.slice(29)}`,
  ];
  for (const invalid of invalidHashes) {
    for (const disableAuth of [false, true]) {
      const instance = new Server({ ...settings, PASSWORD_HASH: invalid, DISABLE_AUTH: disableAuth });
      assert.equal(instance.app, undefined);
    }
  }
  assert.equal(errors.mock.callCount(), invalidHashes.length * 2);
  for (const call of errors.mock.calls) {
    assert.deepEqual(call.arguments, ['Web UI and API disabled. PASSWORD_HASH is not a valid bcrypt hash. Generate one with wgpw.']);
  }
});

test('a valid bcrypt hash requires login even if DISABLE_AUTH is true', async () => {
  for (const prefix of ['2a', '2b', '2y']) {
    const hash = `$${prefix}${settings.PASSWORD_HASH.slice(3)}`;
    const instance = new Server({ ...settings, PASSWORD_HASH: hash, DISABLE_AUTH: true });
    const ui = await listen(instance.app);
    assert.match(await (await ui('/')).text(), /Sign In/);
    assert.equal((await ui('/api/session')).status, 401);
    const login = await ui('/', { method: 'POST', body: new URLSearchParams({ password: 'test-password' }) });
    assert.equal(login.status, 303);
    assert.ok(login.headers.get('set-cookie'));
  }
});

test('explicit passwordless mode opens the dashboard and API only with no hash', async ({ mock }) => {
  const warnings = mock.method(console, 'warn', () => {});
  for (const hash of [undefined, '']) {
    const instance = new Server({ ...settings, PASSWORD_HASH: hash, DISABLE_AUTH: true });
    const ui = await listen(instance.app);
    assert.match(await (await ui('/')).text(), /AmneziaWG/);
    assert.deepEqual(await (await ui('/api/session')).json(), { requiresPassword: false, authenticated: true });
    assert.equal((await ui('/api/wireguard/client')).status, 200);
  }
  assert.equal(warnings.mock.callCount(), 2);
  assert.match(warnings.mock.calls[0].arguments[0], /DISABLE_AUTH=true/);
});

test('every language has a non-empty incorrect password message', () => {
  for (const [language, labels] of Object.entries(messages)) {
    assert.match(labels.incorrectPassword, /\S/, language);
  }
});

test('guests receive only a standalone English form, including on login failure', async () => {
  for (const path of ['/', '/?x=1', '/index.html', '/index.html?x=1']) {
    const html = await checkGuest(path, 200);
    assert.match(html, /<title>Sign In<\/title>/);
    assert.match(html, /type="password"/);
    assert.match(html, /Remember me/);
    assert.doesNotMatch(html, /<script|<img|manifest|\/api\/|https?:/i);
  }
  const body = await checkGuest('/', 401, {
    method: 'POST',
    body: new URLSearchParams({ password: 'wrong' }),
  });
  assert.match(body, /Incorrect password/);
  await checkGuest('/api/session', 401, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  });
});

test('all dashboard assets are private, including newly added files', async () => {
  const www = join(__dirname, '../www');
  async function checkDirectory(dir) {
    for (const entry of await readdir(join(www, dir), { withFileTypes: true })) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) await checkDirectory(path);
      else if (path !== '/index.html') await checkGuest(path, 404);
    }
  }
  await checkDirectory('');
  for (const path of ['/favicon.ico', '/img/logo.svg?v=2', '/js/%61pp.js', '/cnf/invalid', '/metrics', '/metrics/json']) {
    await checkGuest(path, 404);
  }
  await checkGuest('/manifest.json', 404, { method: 'HEAD' });
});

test('guests cannot read settings or access the management API', async () => {
  for (const path of [
    'session', 'release', 'lang', 'remember-me', 'ui-traffic-stats', 'ui-chart-type',
    'ui-sort-clients', 'ui-avatar-settings', 'wg-enable-one-time-links', 'wg-enable-expire-time',
    'wireguard/client', 'wireguard/backup', 'wireguard/client/client/qrcode.svg',
    'wireguard/client/client/configuration', 'unknown',
  ]) {
    await checkGuest(`/api/${path}`, 401);
  }
  const client = 'wireguard/client/client';
  const writes = {
    DELETE: ['session', client],
    POST: ['wireguard/client', `${client}/enable`, `${client}/disable`, `${client}/generateOneTimeLink`],
    PUT: ['wireguard/restore', `${client}/name`, `${client}/address`, `${client}/expireDate`],
  };
  for (const [method, paths] of Object.entries(writes)) {
    for (const path of paths) await checkGuest(`/api/${path}`, 401, { method });
  }
  await checkGuest('/api/release', 401, { headers: { authorization: 'wrong' } });
});

test('form login grants access and logout invalidates the previous cookie', async () => {
  const login = await request('/', {
    method: 'POST',
    body: new URLSearchParams({ password: 'test-password', remember: 'on' }),
  });
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), './');
  const cookie = login.headers.get('set-cookie');
  assert.match(cookie, /Expires=/);
  const headers = { cookie: cookie.split(';')[0] };
  const page = await request('/', { headers });
  assert.match(page.headers.get('cache-control'), /no-store/);
  const html = await page.text();
  assert.match(html, /AmneziaWG/);
  assert.match(html, /rel="manifest"[^>]+crossorigin="use-credentials"/);
  for (const path of ['/manifest.json', '/img/logo.svg', '/js/app.js', '/api/release']) {
    assert.equal((await request(path, { headers })).status, 200, path);
  }

  const logout = await request('/api/session', { method: 'DELETE', headers });
  assert.equal(logout.status, 200);
  assert.match(await checkGuest('/', 200, { headers }), /Sign In/);
  await checkGuest('/js/app.js', 404, { headers });
  await checkGuest('/api/session', 401, { headers });
});

test('API login, header authentication and valid one-time links still work', async () => {
  const login = await request('/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'test-password' }),
  });
  assert.deepEqual(await login.json(), { success: true });
  const cookie = login.headers.get('set-cookie');
  assert.doesNotMatch(cookie, /Expires=/);
  const session = await request('/api/session', { headers: { cookie: cookie.split(';')[0] } });
  assert.deepEqual(await session.json(), { requiresPassword: true, authenticated: true });
  const headers = { authorization: 'test-password' };
  assert.equal((await request('/api/release', { headers })).status, 200);
  assert.equal(await (await request('/cnf/abcdef')).text(), 'test configuration');
});

const metricsSettings = { ...settings, ENABLE_PROMETHEUS_METRICS: 'true' };
const metricsPaths = ['/metrics', '/metrics/json'];
const metricsHash = bcrypt.hashSync('metrics-password', 4);

test('metrics require a dedicated TCP port and explicit opt-in for public access', () => {
  assert.equal(settings.PROMETHEUS_PORT, 9091);
  assert.equal(settings.PROMETHEUS_ALLOW_PUBLIC, false);
  const load = (port, allow) => spawnSync(process.execPath, ['-e', `
    const config = require('./config');
    console.log(JSON.stringify([config.PROMETHEUS_PORT, config.PROMETHEUS_ALLOW_PUBLIC]));
  `], {
    cwd: join(__dirname, '..'),
    env: {
      ...process.env,
      ENABLE_PROMETHEUS_METRICS: 'true',
      PROMETHEUS_PORT: port,
      PROMETHEUS_ALLOW_PUBLIC: allow,
    },
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(load('9100', 'true').stdout), [9100, true]);
  assert.deepEqual(JSON.parse(load('', 'false').stdout), [9091, false]);
  assert.deepEqual(JSON.parse(load('9091', 'yes').stdout), [9091, false]);
  for (const value of ['0', '65536', '9091abc', settings.PORT]) {
    assert.match(load(value, 'true').stderr, /PROMETHEUS_PORT must be/);
  }
});

test('omitting ENABLE_PROMETHEUS_METRICS keeps metrics off regardless of access settings', () => {
  assert.equal(settings.ENABLE_PROMETHEUS_METRICS, 'false');
  for (const options of [{}, { PROMETHEUS_ALLOW_PUBLIC: true }, { PROMETHEUS_METRICS_PASSWORD: metricsHash }]) {
    const instance = new Server({ ...settings, PROMETHEUS_PORT: 9100, ...options });
    assert.equal(instance.metricsApp, undefined);
  }
});

test('only the exact value true can enable the metrics listener', () => {
  for (const value of ['', 'false', 'TRUE', '1', 'yes']) {
    const instance = new Server({ ...settings, ENABLE_PROMETHEUS_METRICS: value, PROMETHEUS_ALLOW_PUBLIC: true });
    assert.equal(instance.metricsApp, undefined);
  }
});

test('missing metrics credentials keep the listener closed regardless of the admin password', ({ mock }) => {
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
  for (const password of [settings.PASSWORD_HASH, '']) {
    const instance = new Server({ ...metricsSettings, PASSWORD_HASH: password });
    assert.equal(instance.metricsApp, undefined);
  }
});

test('public metrics run on a separate port with no dashboard or session routes', async () => {
  const instance = new Server({ ...metricsSettings, PROMETHEUS_ALLOW_PUBLIC: true });
  assert.equal(instance.metricsPort, 9091);
  const ui = await listen(instance.app);
  const metrics = await listen(instance.metricsApp);
  const text = await metrics('/metrics');
  assert.equal(text.status, 200);
  assert.equal(text.headers.get('set-cookie'), null);
  assert.match(await text.text(), /wireguard_configured_peers/);
  const json = await metrics('/metrics/json');
  assert.equal(json.status, 200);
  assert.equal((await json.json()).wireguard_configured_peers, 1);

  for (const path of ['/', '/api/session', '/api/wireguard/backup', '/cnf/abcdef', '/js/app.js', '/metrics/other']) {
    assert.equal((await metrics(path)).status, 404, path);
  }
  assert.equal((await metrics('/api/session', { method: 'POST' })).status, 404);
  assert.match(await (await ui('/')).text(), /<title>Sign In<\/title>/);
  assert.equal((await ui('/api/wireguard/client')).status, 401);
  assert.equal((await ui('/js/app.js')).status, 404);
  for (const path of metricsPaths) assert.equal((await ui(path)).status, 404);
});

const basicAuth = (password) => ({
  authorization: `Basic ${Buffer.from(`prometheus:${password}`).toString('base64')}`,
});
test('metrics ignore valid admin sessions and only accept their own Basic Auth password', async () => {
  const instance = new Server({
    ...metricsSettings,
    PROMETHEUS_PORT: 9100,
    PROMETHEUS_METRICS_PASSWORD: metricsHash,
  });
  assert.equal(instance.metricsPort, 9100);
  const ui = await listen(instance.app);
  const metrics = await listen(instance.metricsApp);
  const login = await ui('/', { method: 'POST', body: new URLSearchParams({ password: 'test-password' }) });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0] };
  assert.equal((await ui('/api/session', { headers })).status, 200);
  const credentials = basicAuth('metrics-password');
  assert.equal((await ui('/api/session', { headers: credentials })).status, 401);
  for (const path of metricsPaths) {
    assert.equal((await ui(path, { headers })).status, 404);
    assert.equal((await metrics(path, { headers })).status, 401);
    assert.equal((await metrics(path, { headers: basicAuth('test-password') })).status, 401);
    const response = await metrics(path, { headers: credentials });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  await ui('/api/session', { method: 'DELETE', headers });
  assert.equal((await metrics('/metrics', { headers: credentials })).status, 200);
});

test('a metrics password overrides public access even with a passwordless dashboard', async ({ mock }) => {
  mock.method(console, 'warn', () => {});
  const instance = new Server({
    ...metricsSettings,
    PASSWORD_HASH: '',
    DISABLE_AUTH: true,
    PROMETHEUS_ALLOW_PUBLIC: true,
    PROMETHEUS_METRICS_PASSWORD: metricsHash,
  });
  const metrics = await listen(instance.metricsApp);
  for (const path of metricsPaths) {
    const response = await metrics(path);
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^Basic /);
    assert.equal((await metrics(path, { headers: basicAuth('metrics-password') })).status, 200);
  }
});

test('a disabled dashboard does not disable or weaken separate Prometheus authentication', async ({ mock }) => {
  mock.method(console, 'error', () => {});
  const instance = new Server({
    ...metricsSettings,
    PASSWORD_HASH: 'invalid',
    PROMETHEUS_METRICS_PASSWORD: metricsHash,
  });
  assert.equal(instance.app, undefined);
  const listenCalls = mock.method(HttpServer.prototype, 'listen', () => {});
  mock.method(WireGuard, 'cronJobEveryMinute', () => new Promise(() => {}));
  instance.start();
  assert.equal(listenCalls.mock.callCount(), 1);
  assert.equal(listenCalls.mock.calls[0].arguments[0], settings.PROMETHEUS_PORT);
  listenCalls.mock.restore();
  const metrics = await listen(instance.metricsApp);
  assert.equal((await metrics('/metrics')).status, 401);
  assert.equal((await metrics('/metrics', { headers: basicAuth('metrics-password') })).status, 200);
  assert.equal((await metrics('/api/session')).status, 404);
});

test('authenticated restore bounds declared and streamed JSON before calling WireGuard', async ({ mock }) => {
  const restore = mock.method(WireGuard, 'restoreConfiguration', async () => {});
  const send = (body, type = 'application/json') => request('/api/wireguard/restore', {
    method: 'PUT',
    headers: { authorization: 'test-password', 'content-type': type },
    body,
    duplex: 'half',
  });
  const oversized = ' '.repeat(5 * 1024 * 1024 + 1);
  assert.equal((await send(oversized)).status, 413);
  async function* chunks() {
    yield oversized.slice(0, -1);
    yield ' ';
  }
  assert.equal((await send(chunks())).status, 413);
  assert.equal((await send('{}', 'text/plain')).status, 415);
  for (const invalid of ['{"privateKey":"secret"', 'null', '{}', '{"file":{}}']) {
    const response = await send(invalid);
    assert.equal(response.status, 400);
    assert.doesNotMatch(await response.text(), /secret/);
  }
  assert.equal(restore.mock.callCount(), 0);
  assert.equal((await send(JSON.stringify({ file: 'test' }))).status, 200);
  assert.deepEqual(restore.mock.calls[0].arguments, ['test']);
});

test('rejects invalid client identifiers before lookup, download or change', async () => {
  for (const [path, method] of [['toString/qrcode.svg', 'GET'], ['constructor/configuration', 'GET'],
    ['__proto__', 'DELETE'], ['prototype/enable', 'POST'], ['bad.id/address', 'PUT']]) {
    const response = await request(`/api/wireguard/client/${path}`, {
      method,
      headers: { authorization: 'test-password' },
    });
    assert.equal(response.status, 400, path);
  }
});
