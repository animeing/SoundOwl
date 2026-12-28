// 曲のテンポ（BPM）を測って sound_link.bpm に保存する処理です。
// bpm 列は NULL が未計測、0 が「測ったがテンポを決められなかった」、それ以外が曲のテンポです。
// BPM は付加情報のため、測れなくても曲の登録や音量解析は失敗にしません。列は NULL のまま残り、次の曲登録で測り直します。

/** 測ったがテンポを決められなかった曲に保存する値。NULL（未計測）と区別し、毎回の登録で測り直さないようにする。 */
const UNDETECTED_BPM = 0;

/**
 * 1曲の BPM を測って保存します。失敗しても例外は投げません。
 * @param {{analyzeBpm:(filePath:string)=>Promise<{bpm:number|null}>,repository:{updateBpm:(soundHash:string,bpm:number)=>Promise<void>},
 * filePath:string,soundHash:string,logger?:{error:(...messages:unknown[])=>void}}} options 解析関数、保存先、対象の曲、失敗を書き出すロガー。
 * @returns {Promise<{status:'saved',bpm:number}|{status:'failed'}>} 保存した値、または失敗。
 */
async function measureBpm({ analyzeBpm, repository, filePath, soundHash, logger = console }) {
  try {
    const { bpm } = await analyzeBpm(filePath);
    // テンポを決められなかった曲（null）は、未計測（NULL）と区別するため 0 を保存する。
    const bpmToSave = bpm ?? UNDETECTED_BPM;
    await repository.updateBpm(soundHash, bpmToSave);
    return { status: 'saved', bpm: bpmToSave };
  } catch (error) {
    logger.error('BPM analysis failed:', filePath, error);
    return { status: 'failed' };
  }
}

/**
 * 登録済みの曲がまだ BPM を測っていないかを判定します。
 * bpm 列を足す前の DB の行（bpm が undefined）は、保存先が無いため測らない扱いにします。
 * @param {{bpm?:string|number|null}|null|undefined} sound sound_link の行。bpm は MariaDB の decimal のため文字列で届く。列を足す前の DB の行には bpm が無い（undefined）。
 * @returns {boolean} bpm が NULL（未計測）の時だけ true。
 */
function needsBpmMeasurement(sound) {
  return sound?.bpm === null;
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

/**
 * BPM が 0（テンポを決められなかった）の曲を測り直します。設定画面の測り直しのボタンから使います。
 * 曲ごとに BPM を未計測（NULL）に戻してから、BPM だけを測るジョブを積みます。
 * ジョブを積めなかった曲も NULL のまま残るため、次の全体登録で測られます。
 * @param {{repository:{findSoundsWithUndetectedBpm:(soundHash:string|null)=>Promise<Array<{sound_hash:string,data_link:string}>>,
 * clearUndetectedBpm:(soundHash:string)=>Promise<void>},redis:Parameters<typeof queueBpmMeasurement>[0],soundHash?:string|null,
 * logger?:{error:(...messages:unknown[])=>void}}} options 保存先、解析キュー、1曲に絞る sound_hash（省略時は 0 の曲すべて）、ロガー。
 * @returns {Promise<{count:number,queued:number}>} 未計測に戻した曲数と、そのうちジョブを積めた曲数。
 */
async function remeasureUndetectedBpm({ repository, redis, soundHash = null, logger = console }) {
  const sounds = await repository.findSoundsWithUndetectedBpm(soundHash);
  let queued = 0;
  for (const sound of sounds) {
    await repository.clearUndetectedBpm(sound.sound_hash);
    if (await queueBpmMeasurement(redis, sound, logger)) {
      queued++;
    }
  }
  return { count: sounds.length, queued };
}

export { UNDETECTED_BPM, bpmOnlyJob, measureBpm, needsBpmMeasurement, queueBpmMeasurement, remeasureUndetectedBpm };
