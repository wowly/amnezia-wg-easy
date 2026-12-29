'use strict';

const { isIPv4 } = require('node:net');
const { WG_DEFAULT_ADDRESS } = require('../config');
const ServerError = require('./ServerError');
const { v2Fields, v3Fields, validateV3Fields } = require('./AmneziaConfig');

const MAX_RESTORE_BYTES = 5 * 1024 * 1024;

function check(valid, field) {
  if (!valid) throw new ServerError(`Invalid ${field}`, 400);
}

function parseJSON(text) {
  check(typeof text === 'string', 'JSON');
  if (Buffer.byteLength(text) > MAX_RESTORE_BYTES) throw new ServerError('Backup too large', 413);
  try {
    return JSON.parse(text);
  } catch {
    // SyntaxError may include a fragment of a private key.
    throw new ServerError('Invalid JSON', 400);
  }
}

function record(value, fields) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'configuration');
  if (fields) check(Object.keys(value).every((key) => fields.includes(key)), 'configuration field');
}

function singleLine(value, maxLength) {
  return typeof value === 'string' && value.length <= maxLength
    && !/[\p{Cc}\u2028\u2029]/u.test(value);
}

function clientId(id) {
  check(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
    && id !== 'prototype' && !Object.hasOwn(Object.prototype, id), 'client ID');
  return id;
}

function name(value) {
  check(singleLine(value, 128) && value.trim(), 'client name');
}

function date(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) return false;
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(value)) && new Date(day).toISOString().startsWith(day);
}

function expiration(value) {
  if (value === null || value === '') return null;
  check(typeof value === 'string' && date(value), 'expiration date');
  const end = new Date(value);
  end.setUTCHours(23, 59, 59, 0);
  return end;
}

function key(value) {
  check(typeof value === 'string' && value.length === 44, 'key');
  const bytes = Buffer.from(value, 'base64');
  check(bytes.length === 32 && bytes.toString('base64') === value && bytes.some(Boolean), 'key');
}

function number(value, max = 65535, min = 0) {
  return ['string', 'number'].includes(typeof value) && /^\d{1,10}$/.test(value)
    && Number(value) >= min && Number(value) <= max;
}

function protocol(server) {
  const version = server.protocolVersion === undefined ? 1 : server.protocolVersion;
  check([1, 2, 3].includes(version), 'protocol version');
  const fields = ['protocolVersion', 'privateKey', 'publicKey', 'address',
    'jc', 'jmin', 'jmax', 's1', 's2', 'h1', 'h2', 'h3', 'h4'];
  if (version >= 2) fields.push(...v2Fields);
  if (version === 3) fields.push(...v3Fields.map(([, field]) => field));
  record(server, fields);
  for (const field of ['jc', 'jmin', 'jmax']) check(number(server[field]), field);
  check(Number(server.jmin) <= Number(server.jmax), 'junk packet sizes');
  for (const field of version === 1 ? ['s1', 's2'] : ['s1', 's2', 's3', 's4']) {
    check(number(server[field], 65535, version === 3 ? 12 : 0), field);
  }
  for (const field of ['h1', 'h2', 'h3', 'h4']) {
    const value = server[field];
    check(typeof value === 'number' || singleLine(value, 21), field);
    const parts = String(value).split('-');
    check(parts.length <= (version === 1 ? 1 : 2) && parts.every((n) => number(n, 0xffffffff))
      && Number(parts[0]) <= Number(parts.at(-1)), field);
  }
  for (const field of ['i1', 'i2', 'i3', 'i4', 'i5']) {
    const value = server[field];
    if (value === undefined || value === '') continue;
    check(singleLine(value, 4096) && /^(?:<t>|<b 0x(?:[\da-fA-F]{2})+>|<r[dc]? \d{1,5}>)+$/.test(value), field);
    for (const [, size] of value.matchAll(/<r[dc]? (\d+)>/g)) check(number(size), field);
  }
  if (version === 3) validateV3Fields(server);
}

function configuration(config) {
  record(config, ['server', 'clients']);
  const { server, clients } = config;
  record(server);
  record(clients);
  protocol(server);
  key(server.privateKey);
  key(server.publicKey);
  check(WG_DEFAULT_ADDRESS.endsWith('.x') && typeof server.address === 'string' && isIPv4(server.address)
    && server.address === WG_DEFAULT_ADDRESS.replace('x', '1'), 'server address');
  const prefix = server.address.slice(0, -1);
  const addresses = new Set([server.address, `${prefix}0`, `${prefix}255`]);
  const publicKeys = new Set([server.publicKey]);
  for (const [id, client] of Object.entries(clients)) {
    clientId(id);
    record(client, ['id', 'name', 'address', 'privateKey', 'publicKey', 'preSharedKey',
      'createdAt', 'updatedAt', 'expiredAt', 'enabled', 'allowedIPs', 'oneTimeLink', 'oneTimeLinkExpiresAt']);
    check(client.id === undefined || client.id === id, 'client ID');
    name(client.name);
    check(typeof client.enabled === 'boolean', 'client status');
    check(typeof client.address === 'string' && isIPv4(client.address) && client.address.startsWith(prefix)
      && !addresses.has(client.address), 'client address');
    addresses.add(client.address);
    key(client.publicKey);
    check(!publicKeys.has(client.publicKey), 'duplicate public key');
    publicKeys.add(client.publicKey);
    if (client.privateKey != null) key(client.privateKey);
    if (client.preSharedKey != null) key(client.preSharedKey);
    for (const field of ['createdAt', 'updatedAt', 'expiredAt', 'oneTimeLinkExpiresAt']) {
      if (client[field] != null) check(date(client[field]), field);
    }
    if (client.allowedIPs != null) check(singleLine(client.allowedIPs, 4096), 'allowed IPs');
    if (client.oneTimeLink != null) {
      check(typeof client.oneTimeLink === 'string' && /^[a-f0-9]{1,8}$/.test(client.oneTimeLink), 'one-time link');
    }
  }
}

module.exports = {
  MAX_RESTORE_BYTES, parseJSON, configuration, clientId, name, expiration,
};
