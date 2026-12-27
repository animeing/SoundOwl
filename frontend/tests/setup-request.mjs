/**
 * セットアップの DB 作成要求が、作り直しの確認（confirm_rebuild=1）を受けたものかを判定する。
 * 画面は multipart のフォームで送るが、URL エンコードで送られても判定できるようにしておく。
 * @param {import('@playwright/test').Request} request setup_database_table への要求。
 * @returns {boolean} 作り直しの確認を受けた要求なら true。
 */
export function isRebuildConfirmed(request) {
  const body = request.postData() || '';
  return /name="confirm_rebuild"\s+1/.test(body) || /confirm_rebuild=1/.test(body);
}
