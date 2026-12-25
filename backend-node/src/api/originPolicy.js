import { isIP } from 'node:net';

/**
 * ブラウザから届いた要求の送信元（Origin）を許可するかを判定します。
 *
 * - まず、要求のあて先（Host ヘッダー）の名前を確かめます（isAllowedHost）。家庭内で使う名前か、許可一覧に書いた
 *   ホスト名でなければ、Origin の有無にかかわらず断ります。
 * - Origin が無い要求（curl、フロントエンドサーバーの中継、img/audio の読み込みなど）は従来どおり許可します。
 * - 許可一覧に Origin が明記されていれば許可します。
 * - 許可一覧が `*` のときは、Origin のホスト名がこの API へ届いた Host のホスト名と同じ場合だけ許可します。
 *   フロントエンド（例: http://<server-ip>/）とバックエンド（http://<server-ip>:3000/）がポート違いで
 *   同じホストにある構成を設定なしで使え、別サイトのページからの要求は断ります。
 *
 * @param {{headers?:Record<string, unknown>}} req Origin と Host を参照する HTTP request。
 * @param {string[]} [allowOrigins=['*']] CORS 許可 Origin 一覧。
 * @returns {boolean} 要求を処理してよい場合は true。
 */
function isAllowedOrigin(req, allowOrigins = ['*']) {
  if (!isAllowedHost(req, allowOrigins)) {
    return false;
  }
  const origin = headerValue(req?.headers?.origin);
  if (!origin) {
    return true;
  }
  if (allowOrigins.includes(origin)) {
    return true;
  }
  if (!allowOrigins.includes('*')) {
    return false;
  }
  const originHost = originHostname(origin);
  const requestHost = hostHeaderHostname(headerValue(req.headers.host));
  return Boolean(originHost && requestHost && originHost === requestHost);
}

/**
 * 要求のあて先（Host ヘッダー）の名前が、SoundOwl を開く名前として受け付けられるかを判定します。
 *
 * 受け付けるのは、IP アドレス、`localhost`、ドットの無い名前（例: `nas`）、家庭内向けの名前
 * （`.local` `.lan` `.home.arpa` `.internal` `.localhost` `.test` で終わる名前）と、許可一覧に書いた送信元のホスト名です。
 * 公開されているドメイン名で開く場合は、その URL を許可一覧（CORS_ALLOW_ORIGINS など）に足します。
 * Host ヘッダーが無い要求（ブラウザ以外）は判定しません。
 *
 * @param {{headers?:Record<string, unknown>}} req Host を参照する HTTP request。
 * @param {string[]} [allowOrigins=['*']] CORS 許可 Origin 一覧。
 * @returns {boolean} あて先の名前を受け付ける場合は true。
 */
function isAllowedHost(req, allowOrigins = ['*']) {
  const hostHeader = req?.headers?.host;
  if (hostHeader === undefined) {
    return true;
  }
  const requestHost = hostHeaderHostname(headerValue(hostHeader));
  if (!requestHost) {
    return false;
  }
  return isPrivateHostname(requestHost)
    || allowOrigins.some((allowedOrigin) => originHostname(allowedOrigin) === requestHost);
}

// 家庭内のネットワークで使われ、公開の DNS では使われない名前の接尾辞（.test は試験用に予約された名前で、CI の画面試験が使う）。
const PRIVATE_HOSTNAME_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal', '.localhost', '.test'];

/**
 * 設定なしで受け付ける、家庭内で使う名前かを判定します。
 * @param {string} hostname 小文字にした Host のホスト名（IPv6 は角かっこ付き）。
 * @returns {boolean} IP アドレス・localhost・ドットの無い名前・家庭内向けの接尾辞なら true。
 */
function isPrivateHostname(hostname) {
  // 末尾のドット（`soundowl.lan.`）は同じ名前として扱う。
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return isIP(name.replace(/^\[(.*)\]$/, '$1')) !== 0
    || name === 'localhost'
    || !name.includes('.')
    || PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/**
 * 許可しない送信元へ返す応答です。CORS header は付けません。
 * @returns {{status:number,headers:Record<string,string>,body:{status:string,message:string}}} 403 応答。
 */
function forbiddenOriginResponse() {
  return {
    status: 403,
    headers: { 'content-type': 'application/json' },
    body: {
      status: 'error',
      message: 'Request origin is not allowed. Add the frontend URL to CORS_ALLOW_ORIGINS when the frontend and backend use different host names. When you open the frontend or the backend by a domain name, add that URL too (both URLs when they use different domain names).',
    },
  };
}

function headerValue(value) {
  if (Array.isArray(value)) {
    return String(value[0] || '').trim();
  }
  return typeof value === 'string' ? value.trim() : '';
}

function originHostname(origin) {
  try {
    const url = new URL(origin);
    if (!['http:', 'https:'].includes(url.protocol)) {
      return '';
    }
    return url.hostname.toLowerCase();
  } catch {
    return '';
  }
}

function hostHeaderHostname(host) {
  if (!host) {
    return '';
  }
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export { forbiddenOriginResponse, isAllowedHost, isAllowedOrigin };
