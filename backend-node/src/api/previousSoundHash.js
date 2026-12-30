import { decompressHash } from '../utils/hash.js';

/**
 * 再生通知の PreviousSoundHash（直前に再生を終えた曲）を圧縮前の hash に戻します。
 * 前の曲は付け足しの情報なので、無い・読めない値は「前の曲なし」とし、再生の記録そのものは止めません。
 * @param {string|undefined} value 圧縮済みの hash。
 * @returns {string|null} 圧縮前の hash。無い・読めない時は null。
 */
function parsePreviousSoundHash(value) {
  if (!value) {
    return null;
  }
  try {
    return decompressHash(decodeURIComponent(value));
  } catch {
    // % の後が16進数でないなど、URL として読めない値。
    return null;
  }
}

export { parsePreviousSoundHash };
