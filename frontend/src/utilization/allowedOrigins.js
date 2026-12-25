// 設定画面の「Allowed Origins」で、バックエンドが受け付けるページの送信元を表示・編集するための変換と判定。
// 判定はバックエンドの backend-node/src/api/originPolicy.js と allowedOrigins.js に合わせる。

export const INVALID_ORIGIN_MESSAGE = 'Use http://host or http://host:port, with no path.';

let nextEntryId = 0;

/**
 * 追加の送信元1件を、画面の欄として削除しても取り違えない形にする。
 * @param {string} [origin=''] 送信元の文字列。
 * @returns {{id:number,origin:string}} 一意な id を持つ欄。
 */
export function createOriginEntry(origin = '') {
  nextEntryId += 1;
  return { id: nextEntryId, origin: String(origin) };
}

/**
 * API が返した追加の送信元を、編集する欄の一覧にする。配列でない値は追加なしとして扱う。
 * @param {unknown} origins `/api/allowed_origins` の saved。
 * @returns {{id:number,origin:string}[]} 欄の一覧。
 */
export function toOriginEntries(origins) {
  return (Array.isArray(origins) ? origins : []).map((origin) => createOriginEntry(origin));
}

/**
 * 欄の一覧を、保存 API へ送る文字列配列にする。前後の空白と空の欄は送らない。
 * @param {{origin:string}[]} entries 画面の欄の一覧。
 * @returns {string[]} 保存する送信元の一覧（そろえる前の入力のまま）。
 */
export function toOriginValues(entries) {
  return entries
    .map((entry) => String(entry.origin ?? '').trim())
    .filter(Boolean);
}

/**
 * 入力を、ブラウザが Origin ヘッダに入れる形（`http(s)://ホスト[:ポート]`）にそろえる。
 * バックエンドと同じく、パス・クエリ・ユーザー情報を含む値は送信元として扱わない（末尾の / だけは許す）。
 * @param {string} value 入力された送信元。
 * @returns {string} 送信元。送信元として扱えない値なら空文字。
 */
export function toOrigin(value) {
  let url;
  try {
    url = new URL(String(value ?? '').trim());
  } catch {
    return '';
  }
  const hasPartsOutsideOrigin = url.username || url.password || url.search || url.hash || url.pathname !== '/';
  if (!['http:', 'https:'].includes(url.protocol) || hasPartsOutsideOrigin) {
    return '';
  }
  return url.origin;
}

/**
 * 1つの欄の入力が保存できない形なら、欄の下に出す理由を返す。空の欄は保存しないので理由を出さない。
 * @param {string} value 欄の入力。
 * @returns {string} 理由。問題が無ければ空文字。
 */
export function originInputError(value) {
  const trimmed = String(value ?? '').trim();
  return trimmed && !toOrigin(trimmed) ? INVALID_ORIGIN_MESSAGE : '';
}

/**
 * すべての欄が保存できる形かを確かめる。
 * @param {{origin:string}[]} entries 画面の欄の一覧。
 * @returns {boolean} 保存してよいときは true。
 */
export function hasOnlyValidOrigins(entries) {
  return entries.every((entry) => !originInputError(entry.origin));
}

/**
 * このページの送信元を、バックエンドが受け付けるかを判定する（originPolicy.js の isAllowedOrigin と同じ規則）。
 * - バックエンドのあて先の名前（#561 の isAllowedHost）が、家庭内で使う名前か、許可一覧に書いた送信元のホスト名でなければ受け付けない。
 * - 一覧に送信元が明記されていれば受け付ける。
 * - 環境変数の一覧に `*` があれば、ページとバックエンドのホスト名が同じときだけ受け付ける。
 * @param {{pageOrigin:string,backendUrl:string,environment:string[],saved:string[]}} target
 *   pageOrigin はこのページの送信元、backendUrl は API の URL、environment と saved は許可一覧。
 * @param {{checkHost?:boolean}} [rule] checkHost が false なら、あて先の名前の確認（#561 より前の規則）を省く。
 * @returns {boolean} 受け付けるときは true。
 */
export function isPageOriginAllowed({ pageOrigin, backendUrl, environment, saved }, { checkHost = true } = {}) {
  const allowOrigins = [...environment, ...saved.map((origin) => toOrigin(origin))];
  const backendHost = hostname(backendUrl);
  if (checkHost && !isPrivateHostname(backendHost) && !allowOrigins.some((origin) => hostname(origin) === backendHost)) {
    return false;
  }
  if (allowOrigins.includes(pageOrigin)) {
    return true;
  }
  if (!environment.includes('*')) {
    return false;
  }
  return hostname(pageOrigin) !== '' && hostname(pageOrigin) === backendHost;
}

// 家庭内のネットワークで使われ、公開の DNS では使われない名前の接尾辞（originPolicy.js と同じ）。
const PRIVATE_HOSTNAME_SUFFIXES = ['.local', '.lan', '.home.arpa', '.internal', '.localhost', '.test'];

/**
 * 設定なしでバックエンドが受け付ける、家庭内で使う名前かを判定する（originPolicy.js の isPrivateHostname と同じ規則）。
 * @param {string} name URL のホスト名（小文字、IPv6 は角かっこ付き）。読めなかったときは空文字。
 * @returns {boolean} IP アドレス・localhost・ドットの無い名前・家庭内向けの接尾辞なら true。
 */
export function isPrivateHostname(name) {
  if (name === '') {
    return false;
  }
  // 末尾のドット（`soundowl.lan.`）は同じ名前として扱う。
  const host = name.endsWith('.') ? name.slice(0, -1) : name;
  return host.startsWith('[')
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
    || host === 'localhost'
    || !host.includes('.')
    || PRIVATE_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * 保存すると、今は受け付けられているこのページが受け付けられなくなるかを判定する。
 * そうなる保存の前には確認を出す（保存後はこの画面から API を使えなくなるため）。
 * @param {{pageOrigin:string,backendUrl:string,environment:string[],saved:string[]}} current 今の許可一覧。
 * @param {string[]} nextSaved 保存しようとしている追加の送信元。
 * @returns {boolean} 保存でこのページが締め出されるときは true。
 */
export function locksOutPage(current, nextSaved) {
  // バックエンドがあて先の名前を確かめる版（#561）か分からないので、どちらの規則で締め出しになっても確認する。
  return [true, false].some((checkHost) => isPageOriginAllowed(current, { checkHost })
    && !isPageOriginAllowed({ ...current, saved: nextSaved }, { checkHost }));
}

function hostname(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}
