import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * API へ要求を送ってよいページの送信元（Origin）一覧を管理します。
 *
 * 環境変数 CORS_ALLOW_ORIGINS の一覧に、API から保存した追加の送信元を足して使います。
 * フロントエンドとバックエンドを別のホスト名で動かす場合に、再起動せずに送信元を足せます。
 * 追加の送信元は JSON ファイル（allowed-origins.json）へ保存し、再起動後も使います。
 *
 * @param {{envOrigins?:string[],filePath:string,logger?:{error:Function}}} options
 *   envOrigins は CORS_ALLOW_ORIGINS の一覧、filePath は追加の送信元を保存する JSON ファイルのパス。
 * @returns {{allowOrigins:string[],load:()=>Promise<void>,describe:()=>{environment:string[],saved:string[]},save:(requestedOrigins:string|string[]|null|undefined)=>Promise<{ok:boolean,invalid:string[]}>}}
 *   httpServer の cors 設定として渡せる、許可一覧を持つオブジェクト。
 */
function createAllowedOrigins({ envOrigins = ['*'], filePath, logger = console }) {
  // 環境変数 CORS_ALLOW_ORIGINS から読んだ一覧。起動中は変わらない。
  const environmentOrigins = [...envOrigins];
  // API から保存した追加の送信元。保存に成功したときだけ置き換える。
  let savedExtraOrigins = [];
  // 保存は1件ずつ順に行い、一時ファイルを書いてから置き換える。
  // 同時の更新でファイルが壊れず、最後に受け付けた一覧が残る。
  let previousSave = Promise.resolve();
  let writeCount = 0;
  return {
    /** httpServer が要求ごとに読む、現在の許可一覧（環境変数の一覧＋追加の送信元）。 */
    get allowOrigins() {
      return [...environmentOrigins, ...savedExtraOrigins];
    },
    /** 保存済みの追加の送信元を読み込みます。読めない場合は追加なしとして起動を続けます。 */
    async load() {
      try {
        // allowed-origins.json の中身。正しく保存されていれば { origins: string[] } の形。
        const savedOriginsFileContent = JSON.parse(await fs.readFile(filePath, 'utf8'));
        savedExtraOrigins = normalizeOrigins(savedOriginsFileContent?.origins).origins;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.error('Allowed origins could not be loaded:', filePath, error.message);
        }
        savedExtraOrigins = [];
      }
    },
    /** 環境変数の一覧と、保存済みの追加の送信元を返します。 */
    describe() {
      return { environment: [...environmentOrigins], saved: [...savedExtraOrigins] };
    },
    /**
     * 追加の送信元を、送られた一覧で置き換えて保存します。1件でも不正なら何も変えません。
     * @param {string|string[]|null|undefined} requestedOrigins 保存したい送信元の配列、
     *   または改行・カンマ・空白・`|` で区切った文字列。空なら追加の送信元を消します。
     * @returns {Promise<{ok:boolean,invalid:string[]}>} 保存できたかと、不正だった値。
     */
    async save(requestedOrigins) {
      const { origins, invalid } = normalizeOrigins(requestedOrigins);
      if (invalid.length > 0) {
        return { ok: false, invalid };
      }
      const currentSave = previousSave.then(async () => {
        writeCount++;
        // 新しい一覧を書き込む一時ファイル。この保存1回の間だけ存在し、
        // 書き込みが終わると allowed-origins.json へ名前を変えて置き換える。
        // 書き込みや置き換えに失敗した場合は、この保存の中で消してから失敗を返す。
        const newOriginsTemporaryFilePath = `${filePath}.${process.pid}.${writeCount}.tmp`;
        await fs.mkdir(path.dirname(filePath), { recursive: true });
        try {
          await fs.writeFile(newOriginsTemporaryFilePath, `${JSON.stringify({ origins }, null, 2)}\n`);
          await fs.rename(newOriginsTemporaryFilePath, filePath);
        } catch (error) {
          await fs.rm(newOriginsTemporaryFilePath, { force: true });
          throw error;
        }
        savedExtraOrigins = origins;
      });
      // 失敗した保存の後も、次の保存を続けられるようにする。失敗は呼び出し元へ返す。
      previousSave = currentSave.catch(() => {});
      await currentSave;
      return { ok: true, invalid: [] };
    },
  };
}

/**
 * 送信元の候補を `http(s)://ホスト[:ポート]` の形へそろえ、不正な値を分けます。
 * パス・クエリ・ユーザー情報を含む値や `*` は送信元として扱わず、不正とします。
 * @param {string|string[]|null|undefined} requestedOrigins 送信元の候補の配列、
 *   または改行・カンマ・空白・`|` で区切った文字列。
 * @returns {{origins:string[],invalid:string[]}} 重複を除いた送信元と、不正だった値。
 */
function normalizeOrigins(requestedOrigins) {
  const originCandidates = Array.isArray(requestedOrigins)
    ? requestedOrigins
    : String(requestedOrigins ?? '').split(/[\s,|]+/);
  const origins = [];
  const invalid = [];
  for (const originCandidate of originCandidates) {
    // 設定画面の入力欄や .env からコピーした値には前後の空白・改行が付きやすい。
    // 空白だけの行を空として読み飛ばし、不正な値を返すときも空白を除いた形で示すために前後を除く。
    const trimmedCandidate = String(originCandidate ?? '').trim();
    if (!trimmedCandidate) {
      continue;
    }
    const origin = toOrigin(trimmedCandidate);
    if (!origin) {
      invalid.push(trimmedCandidate);
    } else if (!origins.includes(origin)) {
      origins.push(origin);
    }
  }
  return { origins, invalid };
}

/**
 * 送信元の候補を、ブラウザが Origin ヘッダに入れる形（`http(s)://ホスト[:ポート]`）に変換します。
 * @param {string} originCandidate 前後の空白を除いた送信元の候補（例: `http://soundowl.lan/`）。
 * @returns {string} 送信元。送信元として扱えない値なら空文字。
 */
function toOrigin(originCandidate) {
  let candidateUrl;
  try {
    candidateUrl = new URL(originCandidate);
  } catch {
    return '';
  }
  // Origin ヘッダはスキーム・ホスト・ポートだけで、ユーザー情報・パス・クエリ・フラグメントは含まない。
  // それらが付いた値は、利用者がページの URL などを誤って入れたものとして受け付けない（末尾の / だけは許す）。
  const hasPartsOutsideOrigin = candidateUrl.username || candidateUrl.password || candidateUrl.search
    || candidateUrl.hash || candidateUrl.pathname !== '/';
  if (!['http:', 'https:'].includes(candidateUrl.protocol) || hasPartsOutsideOrigin) {
    return '';
  }
  return candidateUrl.origin;
}

/**
 * 許可一覧を確認・変更する API handler を作成します。
 * どちらの API も httpServer の送信元確認を通った要求だけが届きます。
 * @param {ReturnType<typeof createAllowedOrigins>} allowedOrigins 許可一覧。
 * @returns {{allowedOrigins:Function,updateAllowedOrigins:Function}} handler マップへ加える関数。
 */
function createAllowedOriginHandlers(allowedOrigins) {
  return {
    /** 環境変数の一覧と、保存済みの追加の送信元を返します。 */
    async allowedOrigins() {
      return jsonResponse(allowedOrigins.describe());
    },
    /** POST された origins で追加の送信元を置き換えます。 */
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

/**
 * JSON を返す API 応答を作成します。
 * @param {object} body JSON として返す本文。
 * @param {number} [status=200] HTTP ステータス。
 * @returns {{status:number,headers:Record<string,string>,body:object}} API 応答。
 */
function jsonResponse(body, status = 200) {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

export { createAllowedOriginHandlers, createAllowedOrigins, normalizeOrigins };
