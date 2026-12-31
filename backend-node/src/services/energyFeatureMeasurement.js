// 曲の音の詰まり具合・勢いの変化・明るさを測って sound_link.onset_rate・loudness_range・brightness に保存する処理です。
// どれも次の曲のおすすめに使う付加情報のため、測れなくても曲の登録・音量解析・BPM・調と歌の高さは失敗にしません。
// 列は NULL のまま残り、次の曲登録で測り直します。

/** 測ったが値を決められなかった曲（短い効果音・無音など）に保存する値。NULL（未計測）と区別し、毎回の登録で測り直さないようにする。 */
const UNDETECTED_ENERGY_FEATURE = -1;

/**
 * 1曲の音の詰まり具合・勢いの変化・明るさを測って保存します。失敗しても例外は投げません。
 * @param {{analyzeEnergyFeatures:(filePath:string)=>Promise<{onsetRate:number|null,loudnessRange:number|null,brightness:number|null}>,
 * repository:{updateEnergyFeatures:(soundHash:string,onsetRate:number,loudnessRange:number,brightness:number)=>Promise<void>},
 * filePath:string,soundHash:string,logger?:{error:(...messages:unknown[])=>void}}} options 解析関数、保存先、対象の曲、失敗を書き出すロガー。
 * @returns {Promise<{status:'saved',onsetRate:number,loudnessRange:number,brightness:number}|{status:'failed'}>} 保存した値、または失敗。
 */
async function measureEnergyFeatures({ analyzeEnergyFeatures, repository, filePath, soundHash, logger = console }) {
  try {
    const { onsetRate, loudnessRange, brightness } = await analyzeEnergyFeatures(filePath);
    const saved = {
      onsetRate: onsetRate ?? UNDETECTED_ENERGY_FEATURE,
      loudnessRange: loudnessRange ?? UNDETECTED_ENERGY_FEATURE,
      brightness: brightness ?? UNDETECTED_ENERGY_FEATURE,
    };
    await repository.updateEnergyFeatures(soundHash, saved.onsetRate, saved.loudnessRange, saved.brightness);
    return { status: 'saved', ...saved };
  } catch (error) {
    logger.error('Energy feature analysis failed:', filePath, error);
    return { status: 'failed' };
  }
}

/**
 * 登録済みの曲がまだ音の詰まり具合・勢いの変化・明るさを測っていないかを判定します。
 * 列を足す前の DB の行（onset_rate が undefined）は、保存先が無いため測らない扱いにします。
 * @param {{onset_rate?:string|number|null}|null|undefined} sound sound_link の行。
 * @returns {boolean} onset_rate が NULL（未計測）の時だけ true。
 */
function needsEnergyFeatureMeasurement(sound) {
  return sound?.onset_rate === null;
}

/**
 * 登録済みの曲の音の詰まり具合・勢いの変化・明るさだけを測る解析ジョブを作ります。音量・BPM・調と歌の高さは測り直しません。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @returns {{file_path:string,hash:string,energy_features_only:true}} 解析キューへ積むジョブ。
 */
function energyFeaturesOnlyJob(sound) {
  return { file_path: sound.data_link, hash: sound.sound_hash, energy_features_only: true };
}

/**
 * 登録済みの曲の音の詰まり具合・勢いの変化・明るさの計測を解析キューへ積みます。積めなくても例外は投げず、次の曲登録で積み直します。
 * @param {{enqueueAudioProcessing:(job:{file_path:string,hash:string,energy_features_only:true})=>Promise<number>}} redis 解析キュー。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @param {{error:(...messages:unknown[])=>void}} [logger=console] 失敗を書き出すロガー。
 * @returns {Promise<boolean>} 積めた時は true。
 */
async function queueEnergyFeatureMeasurement(redis, sound, logger = console) {
  try {
    await redis.enqueueAudioProcessing(energyFeaturesOnlyJob(sound));
    return true;
  } catch (error) {
    logger.error('Could not queue energy feature analysis:', sound.data_link, error);
    return false;
  }
}

export {
  UNDETECTED_ENERGY_FEATURE,
  energyFeaturesOnlyJob,
  measureEnergyFeatures,
  needsEnergyFeatureMeasurement,
  queueEnergyFeatureMeasurement,
};
