'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const childProcess = require('node:child_process');
const { PassThrough } = require('node:stream');
const QRCode = require('qrcode');

const testDirectory = path.join(
  os.tmpdir(),
  `amnezia-wg-easy-${process.pid}-${Date.now()}`,
);
const testDirectoryReady = fs.mkdir(testDirectory, { recursive: true });

process.env.WG_DEFAULT_ADDRESS = '10.8.0.x';
process.env.WG_HOST = 'vpn.example.com';
process.env.WG_PATH = testDirectory;
const protocolEnv = [
  'AWG_PROTOCOL_VERSION', 'S1', 'S2', 'S3', 'S4', 'I1', 'I2', 'I3', 'I4', 'I5',
  'HEADER_PROTECTION_KEY', 'CONTENT_PADDING_ADDITION', 'REKEY_AFTER_TIME',
  'REKEY_TIMEOUT', 'REJECT_AFTER_TIME', 'KEEPALIVE_TIMEOUT', 'MAX_HANDSHAKE_ATTEMPTS',
  'RANDOM_TRAILERS', 'DISABLE_COOKIES',
];
for (const key of protocolEnv) {
  delete process.env[key];
}

const Util = require('../lib/Util');

const originalExec = Util.exec;
const originalQRCodeToString = QRCode.toString;

const key = (n) => Buffer.alloc(32, n).toString('base64');
let sequence = 10;
Util.exec = async (command) => {
  if (command === 'wg show interfaces') return '';
  if (command === 'wg-quick strip') return '[Interface]';
  if (command === 'wg showconf wg0') return '[Interface]\n# previous';
  sequence += 1;
  return key(sequence);
};

const WireGuard = require('../lib/WireGuard');
const settings = require('../config');
const { applyProtocolVersion } = require('../lib/AmneziaConfig');

test.afterEach(() => {
  settings.AWG_PROTOCOL_VERSION = null;
  for (const key of protocolEnv) delete process.env[key];
});

const legacyServer = {
  privateKey: key(1),
  publicKey: key(2),
  address: '10.8.0.1',
  jc: 5,
  jmin: 50,
  jmax: 1000,
  s1: 71,
  s2: 83,
  h1: 1001,
  h2: 1002,
  h3: 1003,
  h4: 1004,
};

const v2Server = {
  ...legacyServer,
  protocolVersion: 2,
  s3: 33,
  s4: 44,
  i1: '<r 101>',
  i2: '<rd 12>',
  i3: '<rc 15>',
  i4: '<b 0x0102>',
  i5: '<t>',
};

const client = {
  name: 'Test client',
  address: '10.8.0.2',
  privateKey: key(3),
  publicKey: key(4),
  preSharedKey: key(5),
  enabled: true,
};

test.after(async () => {
  Util.exec = originalExec;
  QRCode.toString = originalQRCodeToString;
  await fs.rm(testDirectory, { recursive: true });
});

test('a fresh installation creates an AWG 2.0 server configuration', async () => {
  await testDirectoryReady;

  const wireGuard = new WireGuard();
  const config = await wireGuard.__buildConfig();

  assert.equal(config.server.protocolVersion, 2);
  assert.ok(config.server.s3 >= 15 && config.server.s3 < 150);
  assert.ok(config.server.s4 >= 15 && config.server.s4 < 150);

  for (const key of ['i1', 'i2', 'i3', 'i4', 'i5']) {
    const match = /^<r (\d+)>$/.exec(config.server[key]);
    assert.ok(match);
    assert.ok(Number(match[1]) >= 32 && Number(match[1]) < 1000);
  }
});

test('saving a legacy configuration does not silently upgrade it', async () => {
  await testDirectoryReady;
  const config = {
    server: legacyServer,
    clients: { test: client },
  };
  const wireGuard = new WireGuard();

  await wireGuard.__saveConfig(config);
  wireGuard.getConfig = async () => config;

  const json = JSON.parse(await fs.readFile(path.join(testDirectory, 'wg0.json')));
  const generated = await fs.readFile(path.join(testDirectory, 'wg0.conf'), 'utf8');
  const clientConfig = await wireGuard.getClientConfiguration({ clientId: 'test' });

  assert.deepEqual(json, config);
  assert.doesNotMatch(generated, /^(S3|S4|I[1-5]) =/m);
  assert.doesNotMatch(clientConfig, /^(S3|S4|I[1-5]) =/m);
  assert.match(generated, /^S2 = 83$/m);
  assert.match(generated, /^H4 = 1004$/m);
});

test('server, downloaded, and QR source configs contain AWG 2.0 fields', async () => {
  await testDirectoryReady;
  const config = {
    server: v2Server,
    clients: { test: client },
  };
  const wireGuard = new WireGuard();

  await wireGuard.__saveConfig(config);
  wireGuard.getConfig = async () => config;
  let qrSourceConfig;
  QRCode.toString = async (sourceConfig) => {
    qrSourceConfig = sourceConfig;
    return '<svg />';
  };

  const serverConfig = await fs.readFile(path.join(testDirectory, 'wg0.conf'), 'utf8');
  const clientConfig = await wireGuard.getClientConfiguration({ clientId: 'test' });
  await wireGuard.getClientQRCodeSVG({ clientId: 'test' });

  for (const generated of [serverConfig, clientConfig, qrSourceConfig]) {
    assert.match(generated, /^S3 = 33$/m);
    assert.match(generated, /^S4 = 44$/m);
    assert.match(generated, /^I1 = <r 101>$/m);
    assert.match(generated, /^I2 = <rd 12>$/m);
    assert.match(generated, /^I3 = <rc 15>$/m);
    assert.match(generated, /^I4 = <b 0x0102>$/m);
    assert.match(generated, /^I5 = <t>$/m);
    assert.doesNotMatch(generated, /undefined/);
  }
});

test('ENV accepts exactly 1, 2, and 3', () => {
  for (const value of ['1', '2', '3', '3.1', '0', '4', '', '2foo']) {
    const result = childProcess.spawnSync(process.execPath, ['-e', 'require("./config")'], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, AWG_PROTOCOL_VERSION: value },
      encoding: 'utf8',
    });
    if (['1', '2', '3'].includes(value)) assert.equal(result.status, 0, result.stderr);
    else assert.match(result.stderr, /AWG_PROTOCOL_VERSION must be/);
  }
});

for (const version of [1, 2, 3]) {
  test(`fresh installation supports explicit protocol ${version}`, async () => {
    await testDirectoryReady;
    await fs.rm(path.join(testDirectory, 'wg0.json'), { force: true });
    await fs.rm(path.join(testDirectory, 'wg0.conf'), { force: true });
    settings.AWG_PROTOCOL_VERSION = version;
    const config = await new WireGuard().__buildConfig();
    assert.equal(config.server.protocolVersion, version);
    assert.equal('s3' in config.server, version >= 2);
    assert.equal('i1' in config.server, version >= 2);
    assert.equal('headerProtectionKey' in config.server, version === 3);
  });
}

test('AWG 3.1 migration preserves clients and keys and exports matching server, download and QR fields', async () => {
  const original = { server: { ...legacyServer, s1: 0 }, clients: { test: client } };
  await fs.writeFile(path.join(testDirectory, 'wg0.json'), JSON.stringify(original));
  settings.AWG_PROTOCOL_VERSION = 3;
  Object.assign(process.env, {
    CONTENT_PADDING_ADDITION: '16-128',
    REKEY_AFTER_TIME: '100-120',
    REKEY_TIMEOUT: '4-6',
    REJECT_AFTER_TIME: '160-180',
    KEEPALIVE_TIMEOUT: '10-15',
    MAX_HANDSHAKE_ATTEMPTS: '15-20',
    RANDOM_TRAILERS: '1',
    DISABLE_COOKIES: '0',
  });
  const wireGuard = new WireGuard();
  const config = await wireGuard.__buildConfig();
  assert.deepEqual(config.clients, original.clients);
  assert.equal(config.server.privateKey, legacyServer.privateKey);
  assert.equal(config.server.publicKey, legacyServer.publicKey);
  assert.equal(config.server.s1, 12);
  assert.equal(config.server.s2, legacyServer.s2);
  assert.equal(Buffer.from(config.server.headerProtectionKey, 'base64').length, 32);
  await wireGuard.__saveConfig(config);

  let qrSource;
  QRCode.toString = async (source) => {
    qrSource = source;
    return '<svg />';
  };
  const downloaded = await wireGuard.getClientConfiguration({ clientId: 'test' });
  await wireGuard.getClientQRCodeSVG({ clientId: 'test' });
  const server = await fs.readFile(path.join(testDirectory, 'wg0.conf'), 'utf8');
  for (const generated of [server, downloaded, qrSource]) {
    assert.ok(generated.includes(`HeaderProtectionKey = ${config.server.headerProtectionKey}\n`));
    assert.match(generated, /^ContentPaddingAddition = 16-128$/m);
    assert.match(generated, /^RekeyAfterTime = 100-120$/m);
    assert.match(generated, /^RekeyTimeout = 4-6$/m);
    assert.match(generated, /^RejectAfterTime = 160-180$/m);
    assert.match(generated, /^KeepaliveTimeout = 10-15$/m);
    assert.match(generated, /^MaxHandshakeAttempts = 15-20$/m);
    assert.match(generated, /^RandomTrailers = 1$/m);
    assert.match(generated, /^DisableCookies = 0$/m);
    assert.doesNotMatch(generated, /undefined/);
  }
  settings.AWG_PROTOCOL_VERSION = null;
  for (const key of protocolEnv) delete process.env[key];
  const reloaded = await new WireGuard().__buildConfig();
  assert.deepEqual(reloaded, config);

  for (const version of [2, 1]) {
    settings.AWG_PROTOCOL_VERSION = version;
    const downgraded = await new WireGuard().__buildConfig();
    assert.equal(downgraded.server.protocolVersion, version);
    assert.deepEqual(downgraded.clients, original.clients);
    await wireGuard.__saveConfig(downgraded);
    const generated = await fs.readFile(path.join(testDirectory, 'wg0.conf'), 'utf8');
    assert.doesNotMatch(generated, /^(HeaderProtectionKey|ContentPaddingAddition|RandomTrailers|DisableCookies|RekeyAfterTime) =/m);
    if (version === 1) assert.doesNotMatch(generated, /^(S3|S4|I[1-5]) =/m);
  }
});

test('legacy and v2 files are preserved when the protocol ENV is absent', async () => {
  for (const server of [legacyServer, v2Server]) {
    const original = { server, clients: { test: client } };
    await fs.writeFile(path.join(testDirectory, 'wg0.json'), JSON.stringify(original));
    assert.deepEqual(await new WireGuard().__buildConfig(), original);
  }
});

test('invalid AWG 3.1 values fail before overwriting a saved configuration', async () => {
  settings.AWG_PROTOCOL_VERSION = 3;
  const original = JSON.stringify({ server: v2Server, clients: { test: client } });
  await fs.writeFile(path.join(testDirectory, 'wg0.json'), original);
  for (const [env, value, message] of [
    ['S1', '11', /S1 must be/],
    ['S4', '65536', /S4 must be/],
    ['HEADER_PROTECTION_KEY', 'invalid', /HEADER_PROTECTION_KEY/],
    ['HEADER_PROTECTION_KEY', Buffer.alloc(32).toString('base64'), /HEADER_PROTECTION_KEY/],
    ['CONTENT_PADDING_ADDITION', '100-10', /ContentPaddingAddition/],
    ['REKEY_TIMEOUT', '1\nPostUp=bad', /RekeyTimeout/],
    ['RANDOM_TRAILERS', 'true', /RandomTrailers/],
  ]) {
    process.env[env] = value;
    await assert.rejects(new WireGuard().getConfig(), message);
    assert.equal(await fs.readFile(path.join(testDirectory, 'wg0.json'), 'utf8'), original);
    delete process.env[env];
  }
});

test('a custom header key and zero padding addition are preserved', () => {
  settings.AWG_PROTOCOL_VERSION = 3;
  process.env.HEADER_PROTECTION_KEY = Buffer.alloc(32, 7).toString('base64');
  process.env.CONTENT_PADDING_ADDITION = '0';
  const server = { ...v2Server };
  applyProtocolVersion(server);
  assert.equal(server.headerProtectionKey, process.env.HEADER_PROTECTION_KEY);
  assert.equal(server.contentPaddingAddition, '0');
});

test('corrupt saved JSON is not replaced with new keys', async () => {
  await fs.writeFile(path.join(testDirectory, 'wg0.json'), '{broken');
  await assert.rejects(new WireGuard().getConfig(), /Invalid JSON/);
  assert.equal(await fs.readFile(path.join(testDirectory, 'wg0.json'), 'utf8'), '{broken');
});

const jsonPath = path.join(testDirectory, 'wg0.json');
const confPath = path.join(testDirectory, 'wg0.conf');
const transaction = path.join(testDirectory, '.wg0-transaction');
const fixture = { server: v2Server, clients: { test: client } };

async function runningVPN() {
  await fs.writeFile(jsonPath, JSON.stringify(fixture));
  const vpn = new WireGuard();
  await vpn.getConfig();
  return vpn;
}

async function snapshot(vpn) {
  return {
    files: (await fs.readdir(testDirectory)).sort(),
    json: await fs.readFile(jsonPath, 'utf8'),
    conf: await fs.readFile(confPath, 'utf8'),
    memory: await vpn.backupConfiguration(),
  };
}

test('invalid backups fail before staging, migration or VPN commands', async ({ mock }) => {
  const vpn = await runningVPN();
  const before = await snapshot(vpn);
  const exec = mock.method(Util, 'exec');
  const write = mock.method(fs, 'writeFile');
  settings.AWG_PROTOCOL_VERSION = 1;
  const invalidServer = [
    { privateKey: 'secret' }, { publicKey: key(0) }, { address: '10.9.0.1' },
    { protocolVersion: 4 }, { protocolVersion: 1 }, { protocolVersion: 3 },
    { protocolVersion: 3, headerProtectionKey: key(9), randomTrailers: [1] },
    { headerProtectionKey: key(9) }, { s1: -1 }, { jc: ['1'] }, { jmin: 1001 },
    { s4: '123x' }, { h2: '4294967296' }, { h3: '23-1' }, { h1: '12\n' },
    { i1: '<r 1>\rPostUp = bad' }, { i5: '<unknown>' }, { postUp: 'unexpected' },
  ];
  const invalidClient = [
    { name: '  ' }, { name: 'x\ny' }, { name: 'a\u0000' }, { name: 'a\u2028b' },
    { name: {} }, { id: 'mismatch' }, { enabled: 'yes' }, { updatedAt: '2023-02-29' },
    { expiredAt: false }, { privateKey: 'secret' }, { preSharedKey: key(5).slice(1) },
    { publicKey: legacyServer.publicKey }, { oneTimeLink: 'x\n' }, { allowedIPs: 'a\rb' },
    { unexpected: 'invalid' },
  ];
  for (const value of [
    null, {}, [], { ...fixture, clients: [] }, { ...fixture, clients: null },
    ...invalidServer.map((fields) => ({ ...fixture, server: { ...v2Server, ...fields } })),
    ...invalidClient.map((fields) => ({ ...fixture, clients: { test: { ...client, ...fields } } })),
    ...['__proto__', 'toString', 'constructor', 'bad\nid'].map((id) => ({ ...fixture, clients: { [id]: client } })),
    { ...fixture, clients: { test: client, other: { ...client, publicKey: key(7), enabled: false } } },
  ]) {
    await assert.rejects(vpn.restoreConfiguration(JSON.stringify(value)), { statusCode: 400 });
  }
  await assert.rejects(vpn.restoreConfiguration('{"secret":'), { message: 'Invalid JSON' });
  assert.equal(write.mock.callCount(), 0);
  assert.equal(exec.mock.callCount(), 0);
  assert.deepEqual(await snapshot(vpn), before);
});

test('client mutations reject bad input without modifying the committed configuration', async () => {
  const vpn = await runningVPN();
  await vpn.createClient({ name: 'Second' });
  const before = await snapshot(vpn);
  const clientId = 'test';
  for (const address of ['10.8.0.0', '10.8.0.1', '10.8.0.3', '10.8.0.255',
    '10.8.0.02', '10.8.0.4x', '10.9.0.4', '10.8.0.2\n', null, ['10.8.0.7']]) {
    await assert.rejects(vpn.updateClientAddress({ clientId, address }), { statusCode: 400 });
  }
  for (const name of ['', ' ', 'a\tb', 'a\nb', false, 'a'.repeat(129)]) {
    await assert.rejects(vpn.createClient({ name }), { statusCode: 400 });
    await assert.rejects(vpn.updateClientName({ clientId, name }), { statusCode: 400 });
  }
  for (const expireDate of ['2025-02-29', '2020-04-31', '2025-12-01\n', 0, 'tomorrow']) {
    await assert.rejects(vpn.updateClientExpireDate({ clientId, expireDate }), { statusCode: 400 });
    await assert.rejects(vpn.createClient({ name: 'New', expiredDate: expireDate }), { statusCode: 400 });
  }
  await assert.rejects(vpn.getClient({ clientId: 'constructor' }), { statusCode: 400 });
  await assert.rejects(vpn.deleteClient({ clientId: '__proto__' }), { statusCode: 400 });
  assert.deepEqual(await snapshot(vpn), before);
  await vpn.updateClientExpireDate({ clientId, expireDate: '2028-02-29' });
  assert.equal((await vpn.getClient({ clientId })).expiredAt.toISOString(), '2028-02-29T23:59:59.000Z');
  await vpn.updateClientExpireDate({ clientId, expireDate: '' });
  assert.equal((await vpn.getClient({ clientId })).expiredAt, null);
});

test('restore preserves legacy, v2 and v3 keys and matching download and QR content', async () => {
  const vpn = await runningVPN();
  const v3 = {
    ...v2Server, protocolVersion: 3, headerProtectionKey: key(9), contentPaddingAddition: '0-64',
  };
  for (const server of [legacyServer, v2Server, v3]) {
    const backup = { server, clients: { test: { ...client, name: 'Тест 📱' } } };
    await vpn.restoreConfiguration(JSON.stringify(backup));
    assert.deepEqual(JSON.parse(await vpn.backupConfiguration()), backup);
    assert.deepEqual(JSON.parse(await fs.readFile(jsonPath)), backup);
    const download = await vpn.getClientConfiguration({ clientId: 'test' });
    assert.ok(download.includes(client.privateKey));
    assert.ok(download.includes(server.publicKey));
    assert.ok(download.includes(client.preSharedKey));
    assert.equal(download.includes('HeaderProtectionKey'), server === v3);
    assert.equal(download.includes('I1 ='), server !== legacyServer);
    QRCode.toString = originalQRCodeToString;
    assert.equal(await vpn.getClientQRCodeSVG({ clientId: 'test' }),
      await QRCode.toString(download, { type: 'svg', width: 512 }));
  }
});

test('concurrent changes serialize, preserve unique addresses and continue after a rejection', async () => {
  const vpn = await runningVPN();
  const changes = await Promise.allSettled([
    vpn.createClient({ name: 'first' }),
    vpn.updateClientAddress({ clientId: 'test', address: '10.8.0.3' }),
    vpn.createClient({ name: 'second' }),
    vpn.disableClient({ clientId: 'test' }),
  ]);
  assert.deepEqual(changes.map(({ status }) => status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
  const { clients } = JSON.parse(await fs.readFile(jsonPath));
  assert.equal(clients.test.enabled, false);
  assert.deepEqual(Object.values(clients).map(({ address }) => address), ['10.8.0.2', '10.8.0.3', '10.8.0.4']);
  assert.deepEqual(JSON.parse(await vpn.backupConfiguration()).clients, clients);
});

test('existing and newly written configuration files have mode 0600', async () => {
  for (const file of [jsonPath, confPath]) await fs.chmod(file, 0o666);
  const vpn = await runningVPN();
  for (const file of [jsonPath, confPath]) assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await vpn.restoreConfiguration(JSON.stringify(fixture));
  for (const file of [jsonPath, confPath]) assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

for (const [method, step] of [
  ['writeFile', 1], ['writeFile', 2], ['writeFile', 3], ['link', 1], ['link', 2],
  ['rename', 1], ['rename', 2], ['unlink', 1], ['exec', 1], ['exec', 2], ['exec', 3],
]) {
  test(`restore rolls back on ${method} failure at step ${step}`, async ({ mock }) => {
    const vpn = await runningVPN();
    const before = await snapshot(vpn);
    const target = method === 'exec' ? Util : fs;
    const original = target[method];
    let calls = 0;
    const failure = mock.method(target, method, async (...args) => {
      calls += 1;
      if (calls === step) throw new Error('test failure');
      return original(...args);
    });
    const updated = { server: legacyServer, clients: {} };
    await assert.rejects(vpn.restoreConfiguration(JSON.stringify(updated)), /test failure/);
    if (method === 'exec' && step === 3) {
      assert.equal(failure.mock.calls[3].arguments[1].input, '[Interface]\n# previous\n');
    }
    assert.deepEqual(await snapshot(vpn), before);
    await vpn.updateClientName({ clientId: 'test', name: 'Recovered' });
  });
}

test('startup recovers an interrupted file pair replacement and removes temporary data', async () => {
  const vpn = await runningVPN();
  const before = await snapshot(vpn);
  await fs.mkdir(transaction, { mode: 0o700 });
  for (const file of [jsonPath, confPath]) await fs.link(file, path.join(transaction, `old-${path.basename(file)}`));
  await fs.writeFile(path.join(transaction, 'pending'), '');
  await fs.unlink(jsonPath);
  await fs.writeFile(jsonPath, '{invalid');
  const restarted = new WireGuard();
  await restarted.getConfig();
  assert.deepEqual(await snapshot(restarted), before);
});

test('startup checks saved records and never regenerates keys for a missing JSON with an existing config', async ({ mock }) => {
  await runningVPN();
  const original = JSON.stringify({ ...fixture, clients: { test: { ...client, name: 'first\nsecond' } } });
  await fs.writeFile(jsonPath, original);
  const exec = mock.method(Util, 'exec');
  await assert.rejects(new WireGuard().getConfig(), /Invalid client name/);
  assert.equal(await fs.readFile(jsonPath, 'utf8'), original);
  await fs.unlink(jsonPath);
  await assert.rejects(new WireGuard().getConfig(), /Missing wg0.json/);
  assert.equal(exec.mock.callCount(), 0);
});

test('a failed startup restores both files and the previously running interface', async ({ mock }) => {
  const vpn = await runningVPN();
  const before = await snapshot(vpn);
  const commands = [];
  const original = Util.exec;
  mock.method(Util, 'exec', async (command, options) => {
    if (command === 'wg show interfaces') return 'wg0';
    if (command === 'wg-quick up wg0' && !commands.includes(command)) {
      commands.push(command);
      throw new Error('startup failed');
    }
    commands.push(command);
    return original(command, options);
  });
  settings.AWG_PROTOCOL_VERSION = 3;
  await assert.rejects(new WireGuard().getConfig(), /startup failed/);
  assert.deepEqual(commands.slice(-3), ['wg-quick down wg0', 'wg-quick up wg0', 'bash']);
  assert.deepEqual(await snapshot(vpn), before);
});

test('a secondary disk failure retains protected rollback data for the next startup', async ({ mock }) => {
  const vpn = await runningVPN();
  const before = await snapshot(vpn);
  const { rename } = fs;
  let calls = 0;
  const fail = mock.method(fs, 'rename', async (...args) => {
    calls += 1;
    if (calls > 1) throw new Error('disk failure');
    return rename(...args);
  });
  await assert.rejects(vpn.restoreConfiguration(JSON.stringify({ server: legacyServer, clients: {} })), /rollback failed/);
  assert.equal((await fs.stat(transaction)).mode & 0o777, 0o700);
  assert.equal(await vpn.backupConfiguration(), before.memory);
  fail.mock.restore();
  const restarted = new WireGuard();
  await restarted.getConfig();
  assert.deepEqual(await snapshot(restarted), before);
});

test('key generation and sync send private data exclusively via stdin and redact command errors', async ({ mock }) => {
  const commands = [];
  const secret = key(99);
  const log = mock.method(console, 'log', () => {});
  const errorLog = mock.method(console, 'error', () => {});
  mock.method(Util, 'exec', originalExec);
  mock.method(childProcess, 'execFile', (file, args, callback) => {
    const stdin = new PassThrough();
    stdin.on('data', (data) => commands.push({ file, args, data: data.toString() }));
    stdin.on('end', () => {
      if (file === 'bash') callback(new Error(secret), '', secret);
      else callback(null, args[0] === 'genkey' ? secret : key(100));
    });
    stdin.resume();
    return { stdin };
  });
  const result = await Util.generateKeys();
  assert.equal(result.privateKey, secret);
  await assert.rejects(Util.syncConfig(secret), { message: 'VPN command failed' });
  assert.equal(commands.length, 2);
  assert.deepEqual(commands[0].args, ['pubkey']);
  for (const { file, args, data } of commands) {
    assert.ok(![file, ...args].join(' ').includes(secret));
    assert.equal(data, `${secret}\n`);
  }
  assert.equal(log.mock.callCount(), 0);
  assert.equal(errorLog.mock.callCount(), 0);
});

test('corrupt staged content is rejected before either live file is replaced', async ({ mock }) => {
  const vpn = await runningVPN();
  const before = await snapshot(vpn);
  const { writeFile } = fs;
  mock.method(fs, 'writeFile', (file, data, options) => writeFile(file,
    file === path.join(transaction, 'wg0.conf') ? 'truncated' : data, options));
  const rename = mock.method(fs, 'rename');
  await assert.rejects(vpn.disableClient({ clientId: 'test' }), /Cannot verify staged/);
  assert.equal(rename.mock.callCount(), 0);
  assert.deepEqual(await snapshot(vpn), before);
});

test('readers keep the last committed version while VPN synchronization is in progress', async ({ mock }) => {
  const vpn = await runningVPN();
  const before = await vpn.backupConfiguration();
  mock.method(Util, 'syncConfig', async () => {
    assert.equal(await vpn.backupConfiguration(), before);
    assert.equal(JSON.parse(await fs.readFile(jsonPath)).clients.test.enabled, false);
  });
  await vpn.disableClient({ clientId: 'test' });
  assert.equal((await vpn.getClient({ clientId: 'test' })).enabled, false);
});
