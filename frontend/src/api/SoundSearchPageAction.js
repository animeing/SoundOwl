import { ApiClientClass } from './apiClient/ApiClientClass';

/** 検索語に一致する曲を、先頭から offset 件を飛ばして limit 件読む（#477）。 */
export class SoundSearchPageAction {
  /**
   * @param {string} searchWord 検索語。
   * @param {number} offset 飛ばす件数。
   * @param {number} limit 読む件数。
   * @returns {Promise<unknown[]>} 検索 API が返した曲の配列。
   */
  async execute(searchWord, offset, limit) {
    const form = new URLSearchParams({ SearchWord: searchWord, offset: String(offset), limit: String(limit) });
    const response = await new ApiClientClass('sound_search.php', 'post').execute(form);
    return Array.isArray(response.data) ? response.data : [];
  }
}
