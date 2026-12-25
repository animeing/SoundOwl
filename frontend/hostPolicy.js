const { isIP } = require('node:net');

// フロントエンドのサーバーへの要求のあて先（Host ヘッダー）の名前を確かめる。
// バックエンドの backend-node/src/api/originPolicy.js の isAllowedHost と同じ規則にする。

// 家庭内のネットワークで使われ、公開の DNS では使われない名前の接尾辞（.test は試験用に予約された名前で、CI の画面試験が使う）。
const PRIVATE_HOSTNAME_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal', '.localhost', '.test'];

/**
 * 許可一覧（CORS_ALLOW_ORIGINS と同じカンマ区切り）から、受け付けるホスト名を取り出す。
 * `*` や URL として読めない値は無視する。
 * @param {string|undefined} value カンマ区切りの送信元一覧。
 * @returns {string[]} 小文字のホスト名。
 */
function parseAllowedHostnames(value) {
  return String(value || '')
    .split(',')
    .map((origin) => urlHostname(origin.trim()))
    .filter(Boolean);
}

/**
 * Host ヘッダーの名前を、SoundOwl を開く名前として受け付けるかを判定する。
 * IP アドレス・localhost・ドットの無い名前・家庭内向けの接尾辞の名前と、許可一覧のホスト名を受け付ける。
 * Host ヘッダーが無い要求（ブラウザ以外）は判定しない。
 * @param {string|undefined} hostHeader Host ヘッダーの値。
 * @param {string[]} allowedHostnames parseAllowedHostnames で取り出したホスト名。
 * @returns {boolean} 受け付けるときは true。
 */
function isAllowedHost(hostHeader, allowedHostnames = []) {
  if (hostHeader === undefined) {
    return true;
  }
  const hostname = urlHostname(`http://${String(hostHeader).trim()}`);
  if (!hostname) {
    return false;
  }
  // 末尾のドット（`soundowl.lan.`）は同じ名前として扱う。
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  return isIP(name.replace(/^\[(.*)\]$/, '$1')) !== 0
    || name === 'localhost'
    || !name.includes('.')
    || PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => name.endsWith(suffix))
    || allowedHostnames.includes(hostname);
}

function urlHostname(value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return '';
  }
}

module.exports = { isAllowedHost, parseAllowedHostnames };
