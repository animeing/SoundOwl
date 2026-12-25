/** アーティスト名の区切り文字です。 */
const ARTIST_NAME_SEPARATOR = ' / ';

/**
 * アルバム一覧の 1 件から、表示するアーティスト名を並べます。
 * artists があれば空でない名前を重複なく並べ、無ければ代表アーティストの名前だけを返します。
 * @param {{artist?:{artist_name?:string}|null,artists?:Array<{artist_name?:string}|null>|null}|null|undefined} albumClip アルバム一覧 API の 1 件。
 * @returns {string[]} 表示するアーティスト名。名前が無ければ空配列です。
 */
function albumArtistNameList(albumClip) {
  const artists = Array.isArray(albumClip?.artists) ? albumClip.artists : [];
  const names = [...new Set(artists.map((artist) => artist?.artist_name).filter(Boolean))];
  if (names.length > 0) {
    return names;
  }
  const representative = albumClip?.artist?.artist_name;
  return representative ? [representative] : [];
}

/**
 * アルバム一覧の 1 件から、表示するアーティスト名を作ります。
 * @param {Parameters<typeof albumArtistNameList>[0]} albumClip アルバム一覧 API の 1 件。
 * @returns {string} 表示するアーティスト名を「 / 」でつないだもの。名前が無ければ空文字です。
 */
function albumArtistNames(albumClip) {
  return albumArtistNameList(albumClip).join(ARTIST_NAME_SEPARATOR);
}

export { albumArtistNameList, albumArtistNames, ARTIST_NAME_SEPARATOR };
