import { AudioPlayStateEnum } from './enum/AudioPlayStateEnum';

/**
 * ブラウザが直接再生できない形式でも WAV に変換して鳴らせる音源か判定します。
 * 変換は SoundOwl の音源配信（sound_create）にだけ行います。
 * @param {string} src audio 要素の src。
 * @returns {boolean} 変換の対象なら true。
 */
export function isConversionSource(src) {
  return String(src ?? '').includes('sound_create');
}

/**
 * 直接再生できなかった音源を WAV に変換して鳴らします（#464）。
 *
 * 変換の間に別の曲の再生・一時停止・停止・曲の差し替えがあれば、変換した音は鳴らしません。
 * 変換に失敗したときや、変換した音の play() が拒否されたときは、再生の失敗として表示を一時停止に戻して知らせます。
 *
 * @param {{audio:HTMLAudioElement,playList:{currentAudioClip?:{src:string}},audioPlayStateAction:{currentPlayState:string},playbackController:{playRequestId:number,playFailed:(requestId:number, error:unknown)=>void}}} player 再生中の AudioPlayer。
 * @param {(src:string)=>Promise<string>} convert 音源を WAV に変換し、その URL を返す関数。
 * @returns {Promise<void>} 変換と再生の要求が終わると解決します。
 */
export async function playConvertedSound(player, convert) {
  const audioSrc = player.audio.src;
  const requestId = player.playbackController.playRequestId;
  let wavUrl;
  try {
    wavUrl = await convert(audioSrc);
  } catch (error) {
    player.playbackController.playFailed(requestId, error);
    return;
  }
  const stillWanted = requestId === player.playbackController.playRequestId
    && player.audioPlayStateAction.currentPlayState == AudioPlayStateEnum.PLAY
    && decodeURI(audioSrc) == player.playList.currentAudioClip?.src;
  if (!stillWanted) {
    return;
  }
  player.audio.src = wavUrl;
  // 変換した音も鳴らなければ、ほかの失敗と同じく一時停止に戻して知らせる。
  await Promise.resolve(player.audio.play()).catch((error) => player.playbackController.playFailed(requestId, error));
}
