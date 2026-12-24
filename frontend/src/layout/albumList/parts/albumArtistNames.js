/** アーティスト名の区切り文字です。 */
const ARTIST_NAME_SEPARATOR = ' / ';

/**
 * アルバム一覧の 1 件から、表示するアーティストを並べます。
 * artists があれば空でない名前を重複なく並べ、無ければ代表アーティストだけを返します。
 * 同じ名前が複数あれば先に出た方の ID を使います。
 * @param {{artist?:{artist_id?:string,artist_name?:string}|null,artists?:Array<{artist_id?:string,artist_name?:string}|null>|null}|null|undefined} albumClip アルバム一覧 API の 1 件。
 * @returns {Array<{id:string,name:string}>} 表示するアーティスト。ID が無いものは空文字です。
 */
function albumArtists(albumClip) {
  const artists = Array.isArray(albumClip?.artists) ? albumClip.artists : [];
  const listed = new Map();
  for (const artist of artists) {
    const name = artist?.artist_name;
    if (name && !listed.has(name)) {
      listed.set(name, { id: artist.artist_id || '', name });
    }
  }
  if (listed.size > 0) {
    return [...listed.values()];
  }
  const representative = albumClip?.artist;
  if (!representative?.artist_name) {
    return [];
  }
  return [{ id: representative.artist_id || '', name: representative.artist_name }];
}

/**
 * アルバム一覧の 1 件から、表示するアーティスト名を作ります。
 * @param {Parameters<typeof albumArtists>[0]} albumClip アルバム一覧 API の 1 件。
 * @returns {string} 表示するアーティスト名を「 / 」でつないだもの。名前が無ければ空文字です。
 */
function albumArtistNames(albumClip) {
  return albumArtists(albumClip).map((artist) => artist.name).join(ARTIST_NAME_SEPARATOR);
}

export { albumArtists, albumArtistNames, ARTIST_NAME_SEPARATOR };
