// レイアウト比較用の合成API・画像応答を提供する。
import {
  SYNTHETIC_BACKEND_URL as DEFAULT_SYNTHETIC_BACKEND_URL,
  WEBSOCKET_MOCK_URL,
} from './mocks/layout-websocket/config.mjs';

const BACKEND_HOSTNAME = new URL(DEFAULT_SYNTHETIC_BACKEND_URL).hostname;
const TRACKS = Array.from({ length: 16 }, (_, index) => createTrack(index + 1));
const ALBUMS = Array.from({ length: 12 }, (_, index) => createAlbum(index + 1));
const ARTISTS = Array.from({ length: 12 }, (_, index) => createArtist(index + 1));
const PLAYLISTS = [
  { play_list: 'Layout Review Queue', sound_count: 8 },
  { play_list: 'Compact View Checks', sound_count: 6 },
  { play_list: 'Wide Screen Samples', sound_count: 10 },
  { play_list: 'Typography Stress Cases', sound_count: 5 },
];

async function installSyntheticNetworkMocks(page, backendUrl, options = {}) {
  await page.route(
    (url) => Boolean(syntheticPathForUrl(url, backendUrl, options)),
    async (route) => {
      const request = route.request();
      if (request.method() === 'OPTIONS') {
        await route.fulfill({ status: 204, headers: corsHeaders(), body: '' });
        return;
      }

      const url = new URL(request.url());
      const pathname = syntheticPathForUrl(url, backendUrl, options);
      if (pathname.startsWith('/api/')) {
        const response = await responseForApi(pathname, request);
        if (isSyntheticJsonResponse(response)) {
          await fulfillJson(route, response.data, response.status);
          return;
        }
        await fulfillJson(route, response);
        return;
      }
      if (pathname.startsWith('/img/')) {
        await fulfillSvg(route, imageSvg(url.search || pathname));
        return;
      }
      if (pathname.startsWith('/sound_create/')) {
        await route.fulfill({ status: 204, headers: corsHeaders(), body: '' });
        return;
      }
      if (pathname.startsWith('/audio_pulse/')) {
        await route.fulfill({ status: 404, headers: corsHeaders(), body: '' });
      }
    },
  );
}

async function installSyntheticFrontendConfigMock(page, frontendUrl, backendUrl = DEFAULT_SYNTHETIC_BACKEND_URL) {
  const frontendOrigin = new URL(frontendUrl).origin;
  const configScript = buildSyntheticFrontendConfigScript(backendUrl, WEBSOCKET_MOCK_URL);

  await page.addInitScript(configScript);
  await page.route(
    (url) => url.origin === frontendOrigin && url.pathname.endsWith('/front-config.js'),
    async (route) => {
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders(),
          'cache-control': 'no-store',
          'content-type': 'application/javascript; charset=utf-8',
        },
        body: configScript,
      });
    },
  );
}

function buildSyntheticFrontendConfigScript(backendUrl, websocketUrl) {
  const config = {
    backendServer: new URL(backendUrl).href,
    websocketServer: new URL(websocketUrl).href.replace(/\/$/, ''),
  };
  return `window.SoundOwlFrontendConfig = ${JSON.stringify(config)};\n`;
}

function syntheticPathForUrl(requestUrl, backendUrl, options = {}) {
  const request = requestUrl instanceof URL ? requestUrl : new URL(requestUrl);
  const backend = new URL(backendUrl);
  if (request.origin !== backend.origin) {
    return null;
  }

  const basePath = backend.pathname.endsWith('/') ? backend.pathname : `${backend.pathname}/`;
  if (!request.pathname.startsWith(basePath)) {
    return null;
  }

  const pathname = `/${request.pathname.slice(basePath.length).replace(/^\/+/, '')}`;
  return isSyntheticBackendPath(pathname, options) ? pathname : null;
}

function isSyntheticBackendPath(pathname, options = {}) {
  const includeApi = options.includeApi !== false;
  return (includeApi && pathname.startsWith('/api/'))
    || pathname.startsWith('/img/')
    || pathname.startsWith('/sound_create/')
    || pathname.startsWith('/audio_pulse/');
}

async function responseForApi(pathname, request) {
  // 基準画像を撮る古い版のフロントは `.php` 付きの URL を使うため、拡張子の有無を問わず同じ応答を返す（#389）。
  switch (pathname.replace(/^\/api\/+/, '').replace(/\.php$/, '')) {
    case 'album_count_list':
      return ALBUMS.map((album, index) => ({ ...album, count: 100 - index }));
    case 'sound_addtime_list':
    case 'play_count_list':
      return TRACKS;
    case 'sound_search': {
      const params = await requestParameters(request);
      if (!params.has('SearchWord')) {
        return [];
      }
      // 検索 API と同じく、offset 件を飛ばして limit 件（省略時 100 件）を返す。
      const offset = Number(params.get('offset') ?? 0);
      return TRACKS.slice(offset, offset + Number(params.get('limit') ?? 100));
    }
    case 'album_sounds':
      return hasNonEmptyParameter(await requestParameters(request), 'AlbumHash') ? TRACKS : [];
    case 'artist_sounds':
      return hasNonEmptyParameter(await requestParameters(request), 'ArtistHash') ? TRACKS : [];
    case 'history_range_list':
      return hasRange(await requestParameters(request)) ? TRACKS.map(flattenTrack) : [];
    case 'album_list':
      return hasRange(await requestParameters(request)) ? ALBUMS : [];
    case 'artist_list':
      return hasRange(await requestParameters(request)) ? ARTISTS : [];
    case 'playlist_action':
      return playlistResponse(request);
    case 'get_setting':
      return settingsResponse();
    case 'allowed_origins':
      return { environment: ['*'], saved: ['http://soundowl.lan'] };
    case 'site_status':
      return { regist_status: false };
    case 'lock_status':
      return { lock: false };
    case 'registration_failures':
      return { counts: { step1: 0, step2: 0 }, total: 0, failures: [], limit: 25, offset: 0 };
    case 'unanalysed_sounds': {
      const url = new URL(request.url());
      const limit = Number(url.searchParams.get('limit') ?? 25);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const sounds = [
        { hash: 'unanalysed-1', title: 'Unanalysed track one', path: '/music/unanalysed-1.wav' },
        { hash: 'unanalysed-2', title: 'Unanalysed track two', path: '/music/unanalysed-2.wav' },
      ];
      return { total: sounds.length, sounds: sounds.slice(offset, offset + limit), limit, offset };
    }
    case 'undetected_bpm_sounds':
      // 基準画像では BPM 0 の曲は無い（一覧は出ない）。一覧の見た目と動きは bpm-remeasure.spec.mjs で確かめる。
      return { total: 0, sounds: [], limit: 10, offset: 0 };
    case 'sound_equalizer_preset.json':
      return equalizerPresets();
    case 'audio_pulse_data_list':
      return ['Synthetic Small Room.wav', 'Synthetic Bright Hall.wav', 'Synthetic Wide Plate.wav'];
    case 'audio_pulse_data_upload':
    case 'audio_pulse_data_delete':
      return { ok: true };
    case 'setup_database_table':
      // 実際の API と同じく、作成できたときは status: 'success' を返す（画面は success 以外を作成の失敗として扱う）。
      return { status: 'success' };
    case 'update_setting':
    case 'sound_regist':
    case 'action/sound_played':
      return { ok: true };
    case 'sound_data':
      return {
        ...TRACKS[0],
        lyrics: 'Synthetic lyric line one\nSynthetic lyric line two\nSynthetic lyric line three',
      };
    default:
      return { ok: true };
  }
}

async function playlistResponse(request) {
  return playlistResponseForParameters(await requestParameters(request));
}

function playlistResponseForParameters(params) {
  if (params.get('method') === 'names') {
    return syntheticJsonResponse(200, PLAYLISTS);
  }
  if (params.get('method') === 'sounds') {
    const tracks = params.get('name') === PLAYLISTS[0].play_list
      ? TRACKS.slice(0, 8).map(flattenTrack)
      : [];
    return syntheticJsonResponse(200, tracks);
  }
  return syntheticJsonResponse(400, { error: 'Unsupported playlist method' });
}

function syntheticJsonResponse(status, data) {
  return { __layoutSyntheticResponse: true, status, data };
}

function isSyntheticJsonResponse(value) {
  return value?.__layoutSyntheticResponse === true;
}

async function requestParameters(request) {
  const params = new URL(request.url()).searchParams;
  if (request.method() === 'GET' || request.method() === 'HEAD') {
    return params;
  }

  const body = request.postDataBuffer();
  if (!body || body.length === 0) {
    return params;
  }

  const contentType = request.headers()['content-type'] || '';
  if (contentType.includes('multipart/form-data')) {
    const formRequest = new Request(request.url(), {
      method: request.method(),
      headers: { 'content-type': contentType },
      body,
    });
    for (const [name, value] of await formRequest.formData()) {
      params.set(name, String(value));
    }
    return params;
  }

  if (contentType.includes('application/json')) {
    const values = JSON.parse(body.toString('utf8'));
    for (const [name, value] of Object.entries(values)) {
      params.set(name, String(value));
    }
    return params;
  }

  for (const [name, value] of new URLSearchParams(body.toString('utf8'))) {
    params.set(name, value);
  }
  return params;
}

function hasNonEmptyParameter(params, name) {
  return params.has(name) && params.get(name).trim() !== '';
}

function hasRange(params) {
  return ['start', 'end'].every((name) => params.has(name)
    && Number.isFinite(Number(params.get(name)))
    && Number(params.get(name)) >= 0);
}

function createTrack(index) {
  const album = createAlbum(((index - 1) % 6) + 1);
  return {
    sound_hash: `synthetic-sound-${pad(index)}`,
    title: `Synthetic Layout Track ${pad(index)} With Long Title Segment`,
    artist_name: `Synthetic Artist ${pad(((index - 1) % 5) + 1)}`,
    artist_id: `synthetic-artist-${pad(((index - 1) % 5) + 1)}`,
    album,
  };
}

function flattenTrack(track) {
  return {
    sound_hash: track.sound_hash,
    title: track.title,
    artist_name: track.artist_name,
    artist_id: track.artist_id,
    album_title: track.album.album_title,
    album_hash: track.album.album_hash,
  };
}

function createAlbum(index) {
  return {
    album_key: `synthetic-album-${pad(index)}`,
    album_hash: `synthetic-album-${pad(index)}`,
    title: `Synthetic Album ${pad(index)} Responsive Width Trial`,
    album_title: `Synthetic Album ${pad(index)} Responsive Width Trial`,
    artist: {
      artist_id: `synthetic-artist-${pad(((index - 1) % 5) + 1)}`,
      artist_name: `Synthetic Artist ${pad(((index - 1) % 5) + 1)}`,
    },
  };
}

function createArtist(index) {
  return {
    artist_id: `synthetic-artist-${pad(index)}`,
    artist_name: `Synthetic Artist ${pad(index)} Long Display Name`,
    album: createAlbum(index),
  };
}

function settingsResponse() {
  return {
    db_ip_address: '127.0.0.1',
    db_name: 'soundowl_layout_check',
    db_user: 'layout_user',
    db_pass: 'layout_password',
    sound_directory: '/synthetic/sound-library',
    exclusionPaths: 'Temporary Files|Ignore This Folder',
    websocket_retry_count: 2,
    websocket_retry_interval: 2500,
  };
}

function equalizerPresets() {
  return {
    'Synthetic Flat': createEqualizerGains([0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    'Synthetic Bright': createEqualizerGains([2, 1.5, 1, 0.5, 0, 0, 0.5, 1, 1.5, 2]),
    'Synthetic Warm': createEqualizerGains([2, 1.5, 1, 0.5, 0, 0, -0.5, -1, -1.5, -2]),
  };
}

function createEqualizerGains(gains) {
  const frequencies = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  return frequencies.map((hz, index) => ({ hz, gain: gains[index] || 0 }));
}

async function fulfillJson(route, data, status = 200) {
  await route.fulfill({
    status,
    headers: {
      ...corsHeaders(),
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    },
    body: `${JSON.stringify(data)}\n`,
  });
}

async function fulfillSvg(route, body) {
  await route.fulfill({
    status: 200,
    headers: {
      ...corsHeaders(),
      'cache-control': 'public, max-age=31536000',
      'content-type': 'image/svg+xml; charset=utf-8',
    },
    body,
  });
}

function imageSvg(seed) {
  const hash = hashNumber(seed);
  const hueA = hash % 360;
  const hueB = (hueA + 52) % 360;
  const label = String(seed).replace(/[^a-z0-9]+/gi, ' ').trim().slice(0, 18) || 'Synthetic';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="hsl(${hueA} 68% 46%)"/>
        <stop offset="1" stop-color="hsl(${hueB} 74% 58%)"/>
      </linearGradient>
    </defs>
    <rect width="512" height="512" fill="url(#g)"/>
    <circle cx="148" cy="150" r="78" fill="rgba(255,255,255,0.24)"/>
    <circle cx="360" cy="348" r="116" fill="rgba(0,0,0,0.18)"/>
    <path d="M96 354c66-82 126-104 180-66 44 31 83 27 140-20v148H96z" fill="rgba(255,255,255,0.32)"/>
    <text x="256" y="268" text-anchor="middle" font-family="Arial, sans-serif" font-size="34" font-weight="700" fill="white">${escapeSvg(label)}</text>
  </svg>`;
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': '*',
  };
}

function hashNumber(value) {
  let hash = 0;
  for (const char of String(value)) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0;
  }
  return Math.abs(hash);
}

function escapeSvg(value) {
  return value.replace(/[&<>"]/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
  }[char]));
}

function pad(value) {
  return String(value).padStart(2, '0');
}

export {
  BACKEND_HOSTNAME,
  DEFAULT_SYNTHETIC_BACKEND_URL,
  buildSyntheticFrontendConfigScript,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
  isSyntheticBackendPath,
  playlistResponseForParameters,
  syntheticPathForUrl,
};
