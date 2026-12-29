'use strict';

const bcrypt = require('bcryptjs');
const crypto = require('node:crypto');
const basicAuth = require('basic-auth');
const { createServer } = require('node:http');
const { stat, readFile } = require('node:fs/promises');
const { resolve, sep } = require('node:path');

const expressSession = require('express-session');
const debug = require('debug')('Server');

const {
  createApp,
  createError,
  createRouter,
  defineEventHandler,
  fromNodeMiddleware,
  getRouterParam,
  toNodeListener,
  readBody,
  sendRedirect,
  setHeader,
  serveStatic,
} = require('h3');

const WireGuard = require('../services/WireGuard');
const Validation = require('./Validation');
const ServerError = require('./ServerError');
const renderLogin = require('./LoginPage');
const config = require('../config');

function clientIdParam(event) {
  return Validation.clientId(getRouterParam(event, 'clientId'));
}

async function readBackup(event) {
  const { req } = event.node;
  const rejectLargeBody = () => {
    // Drain without buffering so clients can receive 413 while uploading.
    req.resume();
    throw new ServerError('Backup request exceeds 5 MiB', 413);
  };
  if (Number(req.headers['content-length']) > Validation.MAX_RESTORE_BYTES) rejectLargeBody();
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw new ServerError('Expected JSON', 415);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > Validation.MAX_RESTORE_BYTES) rejectLargeBody();
    chunks.push(chunk);
  }
  const body = Validation.parseJSON(Buffer.concat(chunks).toString('utf8'));
  if (typeof body?.file !== 'string') throw new ServerError('Invalid backup', 400);
  return body.file;
}

const noStore = defineEventHandler((event) => {
  setHeader(event, 'Cache-Control', 'private, no-store');
});

const notFound = (event) => {
  event.node.res.statusCode = 404;
  return 'Not Found';
};

const isPasswordValid = (password, hash) => typeof password === 'string' && !!hash && bcrypt.compareSync(password, hash);

// Check the format without running a password comparison at startup.
const isBcryptHash = (hash) => {
  if (typeof hash !== 'string' || hash.length !== 60) return false;
  const match = /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$([./A-Za-z0-9]{22})([./A-Za-z0-9]{31})$/.exec(hash);
  if (!match) return false;

  // The salt and checksum must both use canonical bcrypt base64.
  const [, salt, checksum] = match;
  return bcrypt.encodeBase64(bcrypt.decodeBase64(salt, 16), 16) === salt
    && bcrypt.encodeBase64(bcrypt.decodeBase64(checksum, 23), 23) === checksum;
};

// Metrics have their own listener and never install the dashboard session middleware.
const createMetricsApp = (passwordHash) => {
  const app = createApp();
  app.use(noStore);
  const metrics = (json) => defineEventHandler(async (event) => {
    if (passwordHash && !isPasswordValid(basicAuth(event.node.req)?.pass, passwordHash)) {
      event.node.res.statusCode = 401;
      setHeader(event, 'WWW-Authenticate', 'Basic realm="Metrics"');
      return { error: 'Unauthorized' };
    }
    setHeader(event, 'Content-Type', json ? 'application/json' : 'text/plain');
    return json ? WireGuard.getMetricsJSON() : WireGuard.getMetrics();
  });

  const router = createRouter();
  router
    .get('/metrics', metrics(false))
    .get('/metrics/json', metrics(true));
  app.use(router);
  app.use(defineEventHandler(notFound));
  return app;
};

const cronJobEveryMinute = async () => {
  try {
    await WireGuard.cronJobEveryMinute();
  } catch {
    // eslint-disable-next-line no-console
    console.error('VPN maintenance failed. Retrying in one minute.');
  }
  setTimeout(cronJobEveryMinute, 60 * 1000);
};

module.exports = class Server {

  constructor(settings = config) {
    const {
      PORT,
      WEBUI_HOST,
      RELEASE,
      PASSWORD_HASH,
      DISABLE_AUTH,
      MAX_AGE,
      LANG,
      UI_TRAFFIC_STATS,
      UI_CHART_TYPE,
      WG_ENABLE_ONE_TIME_LINKS,
      UI_ENABLE_SORT_CLIENTS,
      WG_ENABLE_EXPIRES_TIME,
      ENABLE_PROMETHEUS_METRICS,
      PROMETHEUS_ALLOW_PUBLIC,
      PROMETHEUS_PORT,
      PROMETHEUS_METRICS_PASSWORD,
      DICEBEAR_TYPE,
      USE_GRAVATAR,
    } = settings;

    this.port = PORT;
    this.host = WEBUI_HOST;

    if (ENABLE_PROMETHEUS_METRICS === 'true') {
      if (PROMETHEUS_METRICS_PASSWORD || PROMETHEUS_ALLOW_PUBLIC) {
        this.metricsApp = createMetricsApp(PROMETHEUS_METRICS_PASSWORD);
        this.metricsPort = PROMETHEUS_PORT;
      } else {
        // eslint-disable-next-line no-console
        console.warn('Metrics disabled. Set PROMETHEUS_METRICS_PASSWORD or explicitly set PROMETHEUS_ALLOW_PUBLIC=true.');
      }
    }

    // A bad dashboard configuration must not stop metrics or VPN maintenance.
    const requiresPassword = !!PASSWORD_HASH;
    if (requiresPassword && !isBcryptHash(PASSWORD_HASH)) {
      // eslint-disable-next-line no-console
      console.error('Web UI and API disabled. PASSWORD_HASH is not a valid bcrypt hash. Generate one with wgpw.');
      return;
    }
    if (!requiresPassword) {
      if (DISABLE_AUTH !== true) {
        // eslint-disable-next-line no-console
        console.error('Web UI and API disabled. PASSWORD_HASH is missing or empty. Generate one with wgpw.');
        return;
      }
      // eslint-disable-next-line no-console
      console.warn('DISABLE_AUTH=true. The Web UI and API are accessible without a password.');
    }

    const app = createApp();
    this.app = app;
    app.use(noStore);
    app.use(fromNodeMiddleware(expressSession({
      secret: crypto.randomBytes(256).toString('hex'),
      resave: false,
      saveUninitialized: false,
    })));

    const login = (html) => defineEventHandler(async (event) => {
      const { password, remember } = await readBody(event) || {};
      if (!isPasswordValid(password, PASSWORD_HASH)) {
        event.node.res.statusCode = 401;
        if (html) return renderLogin(true);
        return { error: 'Incorrect Password' };
      }

      const { session } = event.node.req;
      if (MAX_AGE > 0 && remember) session.cookie.maxAge = MAX_AGE;
      session.authenticated = true;
      if (html) return sendRedirect(event, './', 303);
      return { success: true };
    });

    const publicRouter = createRouter();
    app.use(publicRouter);
    publicRouter
      .post('/', login(true))
      .post('/api/session', login(false))
      .get('/cnf/:clientOneTimeLink', defineEventHandler(async (event) => {
        if (WG_ENABLE_ONE_TIME_LINKS === 'false') {
          return;
        }
        const clientOneTimeLink = getRouterParam(event, 'clientOneTimeLink');
        const clients = await WireGuard.getClients();
        const client = clients.find((client) => client.oneTimeLink === clientOneTimeLink);
        if (!client) return;
        const clientId = client.id;
        const config = await WireGuard.getClientConfiguration({ clientId });
        await WireGuard.eraseOneTimeLink({ clientId });
        setHeader(event, 'Content-Disposition', `attachment; filename="${clientOneTimeLink}.conf"`);
        setHeader(event, 'Content-Type', 'text/plain');
        return config;
      }));

    // All remaining routes and files belong to the authenticated UI.
    app.use(defineEventHandler((event) => {
      const { req, res } = event.node;
      if (!requiresPassword || req.session.authenticated) return;

      const [path] = event.path.split('?');
      if (path.startsWith('/api/')) {
        if (isPasswordValid(req.headers.authorization, PASSWORD_HASH)) return;
        res.statusCode = 401;
        return { error: 'Unauthorized' };
      }

      if (['GET', 'HEAD'].includes(event.method) && ['/', '/index.html'].includes(path)) {
        return renderLogin(false);
      }

      return notFound(event);
    }));

    const router = createRouter();
    app.use(router);

    router
      .get('/api/release', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return RELEASE;
      }))

      .get('/api/lang', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `"${LANG}"`;
      }))

      .get('/api/remember-me', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return MAX_AGE > 0;
      }))

      .get('/api/ui-traffic-stats', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `${UI_TRAFFIC_STATS}`;
      }))

      .get('/api/ui-chart-type', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `"${UI_CHART_TYPE}"`;
      }))

      .get('/api/wg-enable-one-time-links', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `${WG_ENABLE_ONE_TIME_LINKS}`;
      }))

      .get('/api/ui-sort-clients', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `${UI_ENABLE_SORT_CLIENTS}`;
      }))

      .get('/api/wg-enable-expire-time', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return `${WG_ENABLE_EXPIRES_TIME}`;
      }))

      .get('/api/ui-avatar-settings', defineEventHandler((event) => {
        setHeader(event, 'Content-Type', 'application/json');
        return {
          dicebear: DICEBEAR_TYPE,
          gravatar: USE_GRAVATAR,
        };
      }))

      // Authentication
      .get('/api/session', defineEventHandler(() => {
        return {
          requiresPassword,
          authenticated: true,
        };
      }))
      .delete('/api/session', defineEventHandler((event) => {
        const sessionId = event.node.req.session.id;

        event.node.req.session.destroy();

        debug(`Deleted Session: ${sessionId}`);
        return { success: true };
      }))
      .get('/api/wireguard/client', defineEventHandler(() => {
        return WireGuard.getClients();
      }))
      .get('/api/wireguard/client/:clientId/qrcode.svg', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        const svg = await WireGuard.getClientQRCodeSVG({ clientId });
        setHeader(event, 'Content-Type', 'image/svg+xml');
        return svg;
      }))
      .get('/api/wireguard/client/:clientId/configuration', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        const client = await WireGuard.getClient({ clientId });
        const config = await WireGuard.getClientConfiguration({ clientId });
        const configName = client.name
          .replace(/[^a-zA-Z0-9_=+.-]/g, '-')
          .replace(/(-{2,}|-$)/g, '-')
          .replace(/-$/, '')
          .substring(0, 32);
        setHeader(event, 'Content-Disposition', `attachment; filename="${configName || clientId}.conf"`);
        setHeader(event, 'Content-Type', 'text/plain');
        return config;
      }))
      .post('/api/wireguard/client', defineEventHandler(async (event) => {
        const { name, expiredDate } = await readBody(event) || {};
        await WireGuard.createClient({ name, expiredDate });
        return { success: true };
      }))
      .delete('/api/wireguard/client/:clientId', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        await WireGuard.deleteClient({ clientId });
        return { success: true };
      }))
      .post('/api/wireguard/client/:clientId/enable', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        await WireGuard.enableClient({ clientId });
        return { success: true };
      }))
      .post('/api/wireguard/client/:clientId/generateOneTimeLink', defineEventHandler(async (event) => {
        if (WG_ENABLE_ONE_TIME_LINKS === 'false') {
          throw createError({
            status: 404,
            message: 'Invalid state',
          });
        }
        const clientId = clientIdParam(event);
        await WireGuard.generateOneTimeLink({ clientId });
        return { success: true };
      }))
      .post('/api/wireguard/client/:clientId/disable', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        await WireGuard.disableClient({ clientId });
        return { success: true };
      }))
      .put('/api/wireguard/client/:clientId/name', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        const { name } = await readBody(event) || {};
        await WireGuard.updateClientName({ clientId, name });
        return { success: true };
      }))
      .put('/api/wireguard/client/:clientId/address', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        const { address } = await readBody(event) || {};
        await WireGuard.updateClientAddress({ clientId, address });
        return { success: true };
      }))
      .put('/api/wireguard/client/:clientId/expireDate', defineEventHandler(async (event) => {
        const clientId = clientIdParam(event);
        const { expireDate } = await readBody(event) || {};
        await WireGuard.updateClientExpireDate({ clientId, expireDate });
        return { success: true };
      }));

    const safePathJoin = (base, target) => {
      // Manage web root (edge case)
      if (target === '/') {
        return `${base}${sep}`;
      }

      // Prepend './' to prevent absolute paths
      const targetPath = `.${sep}${target}`;

      // Resolve the absolute path
      const resolvedPath = resolve(base, targetPath);

      // Check if resolvedPath is a subpath of base
      if (resolvedPath.startsWith(`${base}${sep}`)) {
        return resolvedPath;
      }

      throw createError({
        status: 400,
        message: 'Bad Request',
      });
    };

    router
      .get('/api/wireguard/backup', defineEventHandler(async (event) => {
        const config = await WireGuard.backupConfiguration();
        setHeader(event, 'Content-Disposition', 'attachment; filename="wg0.json"');
        setHeader(event, 'Content-Type', 'text/json');
        return config;
      }))
      .put('/api/wireguard/restore', defineEventHandler(async (event) => {
        const file = await readBackup(event);
        await WireGuard.restoreConfiguration(file);
        return { success: true };
      }));

    // Static assets
    const publicDir = resolve(__dirname, '../www');
    app.use(
      defineEventHandler((event) => {
        return serveStatic(event, {
          getContents: (id) => {
            return readFile(safePathJoin(publicDir, id));
          },
          getMeta: async (id) => {
            const filePath = safePathJoin(publicDir, id);

            const stats = await stat(filePath).catch(() => {});
            if (!stats || !stats.isFile()) {
              return;
            }

            if (id.endsWith('.html')) setHeader(event, 'Content-Type', 'text/html');
            if (id.endsWith('.js')) setHeader(event, 'Content-Type', 'application/javascript');
            if (id.endsWith('.json')) setHeader(event, 'Content-Type', 'application/json');
            if (id.endsWith('.css')) setHeader(event, 'Content-Type', 'text/css');
            if (id.endsWith('.png')) setHeader(event, 'Content-Type', 'image/png');
            if (id.endsWith('.svg')) setHeader(event, 'Content-Type', 'image/svg+xml');

            return {
              size: stats.size,
              mtime: stats.mtimeMs,
            };
          },
        });
      }),
    );
  }

  start() {
    if (this.app) {
      createServer(toNodeListener(this.app)).listen(this.port, this.host);
      debug(`Listening on http://${this.host}:${this.port}`);
    }
    if (this.metricsApp) {
      createServer(toNodeListener(this.metricsApp)).listen(this.metricsPort, this.host);
      debug(`Metrics listening on http://${this.host}:${this.metricsPort}`);
    }

    cronJobEveryMinute();
  }

};
