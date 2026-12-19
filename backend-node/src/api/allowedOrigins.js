import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * API へ要求を送ってよいページの送信元（Origin）一覧を管理します。
 *
 * 環境変数 CORS_ALLOW_ORIGINS の一覧に、API から保存した追加の送信元を足して使います。
 * フロントエンドとバックエンドを別のホスト名で動かす場合に、再起動せずに送信元を足せます。
 * 追加の送信元は JSON ファイルへ保存し、再起動後も使います。
 *
 * @param {{envOrigins?:string[],filePath:string,logger?:{error:Function}}} options 環境変数の一覧と保存先。
 * @returns {{allowOrigins:string[],load:()=>Promise<void>,describe:()=>{environment:string[],saved:string[]},save:(values:unknown)=>Promise<{ok:boolean,invalid:string[]}>}}
 *   httpServer の cors 設定として渡せる、許可一覧を持つオブジェクト。
 */
function createAllowedOrigins({ envOrigins = ['*'], filePath, logger = console }) {
  const environment = [...envOrigins];
  let saved = [];
  // 保存は1件ずつ順に行い、一時ファイルを書いてから置き換える。
  // 同時の更新でファイルが壊れず、最後に受け付けた一覧が残る。
  let pendingWrite = Promise.resolve();
  let writeCount = 0;
  return {
    /** httpServer が要求ごとに読む、現在の許可一覧。 */
    get allowOrigins() {
      return [...environment, ...saved];
    },
    /** 保存済みの追加の送信元を読み込みます。読めない場合は追加なしとして起動を続けます。 */
    async load() {
      try {
        const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
        saved = normalizeOrigins(parsed?.origins).origins;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.error('Allowed origins could not be loaded:', filePath, error.message);
        }
        saved = [];
      }
    },
    /** 環境変数の一覧と、保存済みの追加の送信元を返します。 */
    describe() {
      return { environment: [...environment], saved: [...saved] };
    },
    /**
     * 追加の送信元を、送られた一覧で置き換えて保存します。1件でも不正なら何も変えません。
     * @param {unknown} values 送信元の配列、または改行・カンマ・空白区切りの文字列。
     * @returns {Promise<{ok:boolean,invalid:string[]}>} 保存できたかと、不正だった値。
     */
    async save(values) {
      const { origins, invalid } = normalizeOrigins(values);
      if (invalid.length > 0) {
        return { ok: false, invalid };
      }
      const write = pendingWrite.then(async () => {
        writeCount += 1;
        const temporaryPath = `${filePath}.${process.pid}.${writeCount}.tmp`;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(temporaryPath, `${JSON.stringify({ origins }, null, 2)}\n`);
        await fs.rename(temporaryPath, filePath);
        saved = origins;
      });
      // 失敗した保存の後も、次の保存を続けられるようにする。失敗は呼び出し元へ返す。
      pendingWrite = write.catch(() => {});
      await write;
      return { ok: true, invalid: [] };
    },
  };
}

/**
 * 送信元の一覧を `http(s)://ホスト[:ポート]` の形へそろえ、不正な値を分けます。
 * パス・クエリ・ユーザー情報を含む値や `*` は送信元として扱わず、不正とします。
 * @param {unknown} values 送信元の配列、または区切り文字で並べた文字列。
 * @returns {{origins:string[],invalid:string[]}} 重複を除いた送信元と、不正だった値。
 */
function normalizeOrigins(values) {
  const items = Array.isArray(values) ? values : String(values ?? '').split(/[\s,|]+/);
  const origins = [];
  const invalid = [];
  for (const item of items) {
    const value = String(item ?? '').trim();
    if (!value) {
      continue;
    }
    const origin = parseOrigin(value);
    if (!origin) {
      invalid.push(value);
    } else if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return { origins, invalid };
}

function parseOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return '';
  }
  const hasExtraParts = url.username || url.password || url.search || url.hash || url.pathname !== '/';
  if (!['http:', 'https:'].includes(url.protocol) || hasExtraParts) {
    return '';
  }
  return url.origin;
}

/**
 * 許可一覧を確認・変更する API handler を作成します。
 * どちらの API も httpServer の送信元確認を通った要求だけが届きます。
 * @param {ReturnType<typeof createAllowedOrigins>} allowedOrigins 許可一覧。
 * @returns {{allowedOrigins:Function,updateAllowedOrigins:Function}} handler マップへ加える関数。
 */
function createAllowedOriginHandlers(allowedOrigins) {
  return {
    async allowedOrigins() {
      return jsonResponse(allowedOrigins.describe());
    },
    async updateAllowedOrigins({ method, form = {} } = {}) {
      if (method !== 'POST') {
        const response = jsonResponse({ status: 'error', detail: 'Use POST to change the allowed origins.' }, 405);
        response.headers.allow = 'POST';
        return response;
      }
      const result = await allowedOrigins.save(form.origins);
      if (!result.ok) {
        return jsonResponse({
          status: 'error',
          detail: 'Each origin must look like http://host or http://host:port, with no path.',
          invalid: result.invalid,
        }, 400);
      }
      return jsonResponse({ status: 'success', ...allowedOrigins.describe() });
    },
  };
}

function jsonResponse(body, status = 200) {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

export { createAllowedOriginHandlers, createAllowedOrigins, normalizeOrigins };
