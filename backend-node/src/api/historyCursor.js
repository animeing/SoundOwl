/** play_date を API が返す形（formatDateTime の YYYY-MM-DD HH:MM:SS）として受け付ける。 */
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const ID_PATTERN = /^\d+$/;

/**
 * history_range_list の続きを取る位置（最後に受け取った履歴の play_date と id）を読みます（#587）。
 * 位置を渡すと、件数のずれ（OFFSET）ではなくその履歴より古いものから続きを返すため、
 * 読み進める間に履歴が増えたり消えたりしても、境界の履歴が重複・欠落しません。
 * @param {Record<string, unknown>} body history_range_list の要求の本文。
 * @returns {{valid:boolean,cursor:({playDate:string,id:number}|null)}}
 * 位置が無ければ cursor は null。before_date と before_id の片方だけ、または形が違えば valid は false。
 */
function parseHistoryCursor(body) {
  const { before_date: beforeDate, before_id: beforeId } = body;
  if (beforeDate === undefined && beforeId === undefined) {
    return { valid: true, cursor: null };
  }
  const id = Number(beforeId);
  const isDateTime = DATE_TIME_PATTERN.test(String(beforeDate));
  const isHistoryId = ID_PATTERN.test(String(beforeId)) && Number.isSafeInteger(id);
  if (!isDateTime || !isHistoryId) {
    return { valid: false, cursor: null };
  }
  return { valid: true, cursor: { playDate: String(beforeDate), id } };
}

export { parseHistoryCursor };
