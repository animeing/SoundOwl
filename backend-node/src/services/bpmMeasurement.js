// 曲のテンポ（BPM）を測って sound_link.bpm に保存する処理です。
// bpm 列は NULL が未計測、0 が「測ったがテンポを決められなかった」、それ以外が曲のテンポです。
// BPM は付加情報のため、測れなくても曲の登録や音量解析は失敗にしません。列は NULL のまま残り、次の曲登録で測り直します。
// bpm_version 列には測った方式の版を保存し、前の版で 0 にした曲（テンポのある曲も 0 になっていた）を全体登録で測り直します。
import { BPM_ANALYSIS_VERSION } from '../audio/bpm.js';

/** 測ったがテンポを決められなかった曲に保存する値。NULL（未計測）と区別し、毎回の登録で測り直さないようにする。 */
const UNDETECTED_BPM = 0;
/** bpm_version が NULL の行を測った方式の版（#551 の最初の方式）。 */
const FIRST_BPM_ANALYSIS_VERSION = 1;

/**
 * 1曲の BPM を測って保存します。失敗しても例外は投げません。
 * @param {{analyzeBpm:(filePath:string)=>Promise<{bpm:number|null}>,repository:{updateBpm:(soundHash:string,bpm:number,version:number)=>Promise<void>},
 * filePath:string,soundHash:string,logger?:{error:(...messages:unknown[])=>void}}} options 解析関数、保存先、対象の曲、失敗を書き出すロガー。
 * @returns {Promise<{status:'saved',bpm:number}|{status:'failed'}>} 保存した値、または失敗。
 */
async function measureBpm({ analyzeBpm, repository, filePath, soundHash, logger = console }) {
  try {
    const { bpm } = await analyzeBpm(filePath);
    // テンポを決められなかった曲（null）は、未計測（NULL）と区別するため 0 を保存する。
    const bpmToSave = bpm ?? UNDETECTED_BPM;
    await repository.updateBpm(soundHash, bpmToSave, BPM_ANALYSIS_VERSION);
    return { status: 'saved', bpm: bpmToSave };
  } catch (error) {
    logger.error('BPM analysis failed:', filePath, error);
    return { status: 'failed' };
  }
}

/**
 * 登録済みの曲の BPM を全体登録で測るかを判定します。
 * 未計測（bpm が NULL）の曲と、前の方式で「テンポを決められない（0）」とした曲を測ります。
 * 前の方式は演奏のずれやテンポの揺れに弱く、テンポのある曲も 0 にしていたためです。今の方式で 0 になった曲は測り直しません。
 * bpm 列・bpm_version 列を足す前の DB の行（列が undefined）は、保存先や版が分からないため測らない扱いにします。
 * @param {{bpm?:string|number|null,bpm_version?:number|null}|null|undefined} sound sound_link の行。bpm は MariaDB の decimal のため文字列で届く。
 * 列を足す前の DB の行には、その列が無い（undefined）。
 * @returns {boolean} 測る時は true。
 */
function needsBpmMeasurement(sound) {
  if (sound?.bpm === null) {
    return true;
  }
  if (sound?.bpm === undefined || sound.bpm_version === undefined || Number(sound.bpm) !== UNDETECTED_BPM) {
    return false;
  }
  return (sound.bpm_version ?? FIRST_BPM_ANALYSIS_VERSION) < BPM_ANALYSIS_VERSION;
}

/**
 * 登録済みの曲の BPM だけを測る解析ジョブを作ります。音量は測り直しません。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @returns {{file_path:string,hash:string,bpm_only:true}} 解析キューへ積むジョブ。
 */
function bpmOnlyJob(sound) {
  return { file_path: sound.data_link, hash: sound.sound_hash, bpm_only: true };
}

/**
 * 登録済みの曲の BPM 計測を解析キューへ積みます。積めなくても例外は投げず、次の曲登録で積み直します。
 * @param {{enqueueAudioProcessing:(job:{file_path:string,hash:string,bpm_only:true})=>Promise<number>}} redis 解析キュー。enqueueAudioProcessing はジョブを積み、積んだ後のキューの長さを返す。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @param {{error:(...messages:unknown[])=>void}} [logger=console] 失敗を書き出すロガー。
 * @returns {Promise<boolean>} 積めた時は true。
 */
async function queueBpmMeasurement(redis, sound, logger = console) {
  try {
    await redis.enqueueAudioProcessing(bpmOnlyJob(sound));
    return true;
  } catch (error) {
    logger.error('Could not queue BPM analysis:', sound.data_link, error);
    return false;
  }
}

export { UNDETECTED_BPM, bpmOnlyJob, measureBpm, needsBpmMeasurement, queueBpmMeasurement };
