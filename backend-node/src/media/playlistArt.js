import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// PHP版 api/playlist_action.php の createImageData と同じ配置で代表画像を作る。
const CANVAS_SIZE = 200;
const TILE_SIZE = 150;
const START_OFFSET = 105;
const STEP = 21;
const MAX_ALBUMS = 5;

/**
 * PHP版と同じく、JPEG・PNG のアルバムアートだけを合成対象にする。
 * @param {{album_art?:Buffer|null,art_mime?:string|null}|null|undefined} album album 行。
 * @returns {string|null} 一時ファイルの拡張子。合成対象外の場合は null。
 */
function drawableExtension(album) {
  if (!album?.album_art || !album.art_mime) {
    return null;
  }
  if (album.art_mime.includes('jpeg')) {
    return '.jpg';
  }
  if (album.art_mime.includes('png')) {
    return '.png';
  }
  return null;
}

/**
 * 合成するアルバムアートの描画位置を決める。
 * PHP版はプレイリスト先頭から最大5枚のアルバムを逆順に描き、描くたびに左上へ21pxずらす。
 * 合成できないアルバムも位置だけは進めるため、それも再現する。
 * @param {Array<{album_art?:Buffer|null,art_mime?:string|null}|null>} albums プレイリスト順のアルバム行（最大5件）。
 * @returns {Array<{image:Buffer,extension:string,offset:number}>} 背面から順に描く画像と位置。
 */
function planPlaylistArtLayers(albums) {
  const layers = [];
  let offset = START_OFFSET;
  for (const album of [...albums].slice(0, MAX_ALBUMS).reverse()) {
    offset -= STEP;
    const extension = drawableExtension(album);
    if (extension) {
      layers.push({ image: album.album_art, extension, offset });
    }
  }
  return layers;
}

/**
 * ffmpeg で 200x200 の黒い下地に各アルバムアートを 150x150 へ縮小して重ね、PNG を返す。
 * @param {Array<{image:Buffer,extension:string,offset:number}>} layers planPlaylistArtLayers の結果。
 * @param {{execFileImpl?: typeof execFile, tmpRoot?: string}} [options] テスト用の差し替え。
 * @returns {Promise<Buffer>} PNG 画像。
 */
async function composePlaylistArt(layers, { execFileImpl = execFile, tmpRoot = os.tmpdir() } = {}) {
  const workDir = await fs.mkdtemp(path.join(tmpRoot, 'soundowl-playlist-art-'));
  try {
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=black:s=${CANVAS_SIZE}x${CANVAS_SIZE}:d=1`];
    const filters = [];
    let current = '0:v';
    for (const [index, layer] of layers.entries()) {
      const file = path.join(workDir, `album-${index}${layer.extension}`);
      await fs.writeFile(file, layer.image);
      args.push('-i', file);
      const input = index + 1;
      filters.push(`[${input}:v]scale=${TILE_SIZE}:${TILE_SIZE},setsar=1[tile${index}]`);
      filters.push(`[${current}][tile${index}]overlay=${layer.offset}:${layer.offset}:format=auto[canvas${index}]`);
      current = `canvas${index}`;
    }
    filters.push(`[${current}]format=rgb24[out]`);
    args.push('-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1');
    return await new Promise((resolve, reject) => {
      execFileImpl('ffmpeg', args, { encoding: 'buffer', maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || error.message).trim()));
          return;
        }
        const png = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        if (png.length === 0) {
          reject(new Error('ffmpeg returned an empty playlist art image'));
          return;
        }
        resolve(png);
      });
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

/**
 * プレイリストの代表画像を作り、playlist_data.art に保存する。
 */
class PlaylistArtService {
  /**
   * @param {{repository:{listPlaylistArtAlbumHashes:(name:string, limit:number)=>Promise<string[]>,findAlbumByHash:(albumHash:string)=>Promise<{album_art?:Buffer|null,art_mime?:string|null}|null>,updatePlaylistArt:(name:string, art:Buffer)=>Promise<void>},compose?:typeof composePlaylistArt,lockService?:{enterDatabaseWork?:()=>((()=>void)|null)}|null}} dependencies 依存関係。
   * lockService を渡すと、読込から保存までを DB の作業として数え、設定画面からの DB の切替と重ならないようにする。
   */
  constructor({ repository, compose = composePlaylistArt, lockService = null }) {
    this.repository = repository;
    this.compose = compose;
    this.lockService = lockService;
  }

  /**
   * プレイリストの曲順から代表画像を作り直して保存する。
   * @param {string} playlistName プレイリスト名。
   * @returns {Promise<Buffer>} 保存した PNG 画像。
   */
  async refresh(playlistName) {
    // 前の DB から読んで作った画像を、切替後の DB の同名プレイリストへ書かないよう、切替中は作らない。
    // 呼出元は失敗を記録して空の画像で応答し、次の表示で作り直す。
    const leaveDatabase = this.lockService?.enterDatabaseWork ? this.lockService.enterDatabaseWork() : () => {};
    if (!leaveDatabase) {
      throw Object.assign(new Error('The DB settings are being changed.'), { code: 'DB_SWITCHING' });
    }
    try {
      const albumHashes = await this.repository.listPlaylistArtAlbumHashes(playlistName, MAX_ALBUMS);
      const albums = [];
      for (const albumHash of albumHashes) {
        albums.push(await this.repository.findAlbumByHash(albumHash));
      }
      const art = await this.compose(planPlaylistArtLayers(albums));
      await this.repository.updatePlaylistArt(playlistName, art);
      return art;
    } finally {
      leaveDatabase();
    }
  }
}

export {
  MAX_ALBUMS,
  PlaylistArtService,
  composePlaylistArt,
  planPlaylistArtLayers,
};
