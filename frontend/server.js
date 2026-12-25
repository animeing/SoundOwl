const express = require('express');
const { rateLimit } = require('express-rate-limit');
const fs = require('node:fs/promises');
const path = require('node:path');
const { isAllowedHost, parseAllowedHostnames } = require('./hostPolicy');

const projectRoot = path.resolve(__dirname, '..');
const configPath = process.env.FRONTEND_CONFIG_PATH || path.join(__dirname, 'config', 'frontend-settings.json');
const host = process.env.FRONTEND_HOST || process.env.HOST || '0.0.0.0';
const port = Number(process.env.FRONTEND_PORT || process.env.PORT || 8081);
const defaultBackendServer = process.env.FRONTEND_BACKEND_SERVER_DEFAULT || 'http://127.0.0.1:3000/';
const defaultWebSocketServer = process.env.FRONTEND_WEBSOCKET_SERVER_DEFAULT || '';
// 公開のドメイン名で開く場合に受け付けるホスト名。バックエンドと同じ CORS_ALLOW_ORIGINS から読む。
const defaultAllowedHostnames = parseAllowedHostnames(process.env.CORS_ALLOW_ORIGINS);

/**
 * URL 末尾に `/` を付け、プロトコル省略時は `http://` として扱います。
 *
 * @param {string|null|undefined} value 入力された URL。
 * @param {string} fallback 不正または空の場合に使う URL。
 * @returns {string} 正規化済み URL。
 */
function normalizeUrl(value, fallback) {
  const raw = String(value || '').trim();
  const source = raw || fallback;
  const withProtocol = /^[a-z][a-z0-9+.-]*:\/\//i.test(source) ? source : `http://${source}`;
  try {
    const url = new URL(withProtocol);
    return url.href.endsWith('/') ? url.href : `${url.href}/`;
  } catch (_error) {
    return fallback.endsWith('/') ? fallback : `${fallback}/`;
  }
}

function normalizeWebSocketUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) {
    return '';
  }
  const withProtocol = /^wss?:\/\//i.test(raw) ? raw : `ws://${raw}`;
  try {
    const url = new URL(withProtocol);
    return ['ws:', 'wss:'].includes(url.protocol) ? url.href.replace(/\/$/, '') : '';
  } catch (_error) {
    return '';
  }
}

function withRuntimeConfig(config, websocketServer = defaultWebSocketServer) {
  const normalizedWebSocketServer = normalizeWebSocketUrl(websocketServer);
  return normalizedWebSocketServer
    ? { ...config, websocketServer: normalizedWebSocketServer }
    : config;
}

/**
 * Backend proxy に使える URL を検証済み URL として返します。
 * ユーザー入力由来 URL で外部任意ホストへアクセスしないよう、localhost とプライベート IPv4 だけを許可します。
 *
 * @param {string} value 検証する Backend server URL。
 * @returns {URL|null} proxy 先として許可する URL。許可しない場合は null。
 */
function parseAllowedBackendUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch (_error) {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    return null;
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
    return url;
  }
  const parts = hostname.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  const allowed = parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168);
  return allowed ? url : null;
}

/**
 * Backend proxy に使える URL か検証します。
 *
 * @param {string} value 検証する Backend server URL。
 * @returns {boolean} proxy 先として許可する URL の場合は true。
 */
function isAllowedBackendUrl(value) {
  return parseAllowedBackendUrl(value) !== null;
}

/**
 * 検証済み Backend base URL と許可済み path から proxy 先 URL を作成します。
 *
 * @param {string} backendServer FrontServer 設定に保存された Backend server URL。
 * @param {string} safePath `/img` または `/sound_create` で始まる検証済み path。
 * @param {string} search request query string。
 * @returns {URL|null} fetch に渡す proxy 先 URL。Backend URL が許可されない場合は null。
 */
function buildBackendProxyUrl(backendServer, safePath, search) {
  const backendUrl = parseAllowedBackendUrl(backendServer);
  if (!backendUrl) {
    return null;
  }
  return new URL(`${safePath}${search}`, backendUrl);
}

/**
 * FrontServer 設定を JSON から読み込みます。
 *
 * @returns {Promise<{backendServer:string}>} FrontServer 設定。
 */
async function readConfig() {
  try {
    const parsed = JSON.parse(await fs.readFile(configPath, 'utf8'));
    return withRuntimeConfig({
      backendServer: normalizeUrl(parsed.backendServer, defaultBackendServer),
    });
  } catch (_error) {
    return withRuntimeConfig({
      backendServer: normalizeUrl(defaultBackendServer, 'http://127.0.0.1:3000/'),
    });
  }
}

/**
 * FrontServer 設定を JSON へ保存します。
 *
 * @param {{backendServer:string}} config 保存する設定。
 * @returns {Promise<void>} 保存完了時に resolve します。
 */
async function writeConfig(config) {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * Express FrontServer を作成します。
 *
 * @param {{publicRoot?:string,allowedHostnames?:string[]}} options 公開アセットのルートと、
 *   家庭内の名前のほかに受け付けるあて先のホスト名（既定は CORS_ALLOW_ORIGINS から読んだもの）。
 * @returns {import('express').Express} Express app。
 */
function createApp({ publicRoot = projectRoot, allowedHostnames = defaultAllowedHostnames } = {}) {
  const app = express();
  // 家庭内で使う名前でも許可一覧の名前でもないあて先への要求は、どの処理よりも先に断る。
  app.use((req, res, next) => {
    if (isAllowedHost(req.headers.host, allowedHostnames)) {
      next();
      return;
    }
    res.status(403).json({ error: 'Request host name is not allowed. Add the frontend URL to CORS_ALLOW_ORIGINS when you open SoundOwl by a domain name (and the backend URL too when it uses another domain name).' });
  });
  app.use(express.json());

  app.get('/front-api/settings', async (_req, res, next) => {
    try {
      res.json(await readConfig());
    } catch (error) {
      next(error);
    }
  });

  app.post('/front-api/settings', async (req, res, next) => {
    try {
      const backendServer = normalizeUrl(req.body?.backendServer, defaultBackendServer);
      if (!isAllowedBackendUrl(backendServer)) {
        res.status(400).json({ error: 'Invalid backend server' });
        return;
      }
      const config = {
        backendServer,
      };
      await writeConfig(config);
      res.json(withRuntimeConfig(config));
    } catch (error) {
      next(error);
    }
  });

  app.get('/front-config.js', async (_req, res, next) => {
    try {
      const config = await readConfig();
      res.type('application/javascript').send(`window.SoundOwlFrontendConfig = ${JSON.stringify(config)};\n`);
    } catch (error) {
      next(error);
    }
  });

  app.use(['/img', '/sound_create'], async (req, res, next) => {
    try {
      const config = await readConfig();
      const safePath = req.path;
      if (!safePath.startsWith('/img') && !safePath.startsWith('/sound_create')) {
        res.status(400).json({ error: 'Invalid proxy path' });
        return;
      }
      const search = new URL(req.url, 'http://localhost').search;
      const target = buildBackendProxyUrl(config.backendServer, safePath, search);
      if (!target) {
        res.status(400).json({ error: 'Invalid backend server' });
        return;
      }
      const headers = {};
      for (const name of ['range', 'accept', 'user-agent']) {
        if (req.headers[name]) {
          headers[name] = req.headers[name];
        }
      }
      const response = await fetch(target, { method: req.method, headers });
      res.status(response.status);
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'x-cache-load']) {
        const value = response.headers.get(name);
        if (value) {
          res.setHeader(name, value);
        }
      }
      res.send(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      next(error);
    }
  });

  // Only these directories contain public assets. Never mount the repository root:
  // it also contains backend sources, persisted settings, and deployment files.
  for (const directory of ['css', 'js', 'fonts', 'audio_pulse']) {
    app.use(`/${directory}`, express.static(path.join(publicRoot, directory), {
      index: false,
      dotfiles: 'ignore',
    }));
  }
  const publicFiles = ['index.html', 'manifest.json', 'favicon.ico', 'favicon.svg',
    ...[16, 32, 64, 128, 256].map(size => `favicon_${size}x${size}.png`)];
  // Share one per-client quota across root files and HTML aliases. Keep bulk
  // assets and streaming proxies outside this quota so playback is unaffected.
  const publicFileLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 600,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
  });
  for (const filename of publicFiles) {
    const routes = filename === 'index.html' ? ['/', '/index', '/index.html'] : [`/${filename}`];
    app.get(routes, publicFileLimiter, (_req, res) => res.sendFile(filename, { root: publicRoot }));
  }

  return app;
}

if (require.main === module) {
  createApp().listen(port, host, () => {
    console.log(`SoundOwl frontend listening on http://${host}:${port}`);
    console.log(`FrontServer settings: ${configPath}`);
  });
}

module.exports = {
  createApp,
  buildBackendProxyUrl,
  isAllowedBackendUrl,
  normalizeUrl,
  normalizeWebSocketUrl,
  parseAllowedBackendUrl,
  readConfig,
  withRuntimeConfig,
  writeConfig,
};
