/**
 * API が受け取る要求本文の大きさの上限です（#544）。
 *
 * 以前は全 API で共通の 100MB を上限にしていたが、大きな本文が要るのは IR（インパルス応答）の
 * アップロードだけなので、IR とそれ以外で上限を分ける。
 */

/** IR のアップロードを受け取る API のパス。 */
const IMPULSE_RESPONSE_UPLOAD_PATH = '/api/audio_pulse_data_upload.php';

/**
 * IR ファイル1件の上限（20MiB）。
 * ステレオの WAV で、96kHz・32bit float なら約27秒、48kHz・24bit なら約72秒が入る。
 * 部屋や機材の残響の IR は数秒が普通なので、余裕を持って収まる。
 */
const MAX_IMPULSE_RESPONSE_FILE_BYTES = 20 * 1024 * 1024;

/**
 * IR のアップロードの本文の上限。multipart の区切りとヘッダの分だけ、ファイルの上限より少し大きくする。
 * ファイルそのものの大きさは handler で MAX_IMPULSE_RESPONSE_FILE_BYTES と比べる。
 */
const IMPULSE_RESPONSE_UPLOAD_BODY_LIMIT_BYTES = MAX_IMPULSE_RESPONSE_FILE_BYTES + 64 * 1024;

/**
 * IR のアップロード以外の API の本文の上限（1MiB）。
 * 一番大きいのはプレイリストの保存（曲のハッシュの一覧、multipart）で、1曲あたり約120バイト。
 * 1MiB で約8,700曲まで保存できる（それより多い曲を1つのプレイリストに保存すると 413 になる）。
 */
const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

export {
  DEFAULT_BODY_LIMIT_BYTES,
  IMPULSE_RESPONSE_UPLOAD_BODY_LIMIT_BYTES,
  IMPULSE_RESPONSE_UPLOAD_PATH,
  MAX_IMPULSE_RESPONSE_FILE_BYTES,
};
