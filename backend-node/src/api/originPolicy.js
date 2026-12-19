/**
 * ブラウザから届いた要求の送信元（Origin）を許可するかを判定します。
 *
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
  const requestHost = hostHeaderHostname(headerValue(req?.headers?.host));
  return Boolean(originHost && requestHost && originHost === requestHost);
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
      message: 'Request origin is not allowed. Add the frontend URL to CORS_ALLOW_ORIGINS when the frontend and backend use different host names.',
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

export { forbiddenOriginResponse, isAllowedOrigin };
