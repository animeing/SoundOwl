// 曲の調と歌の高さを測って sound_link.music_key・vocal_pitch に保存し、アーティストの歌の高さ（artist.vocal_pitch）を集計し直す処理です。
// どちらも次の曲のおすすめに使う付加情報のため、測れなくても曲の登録・音量解析・BPM は失敗にしません。列は NULL のまま残り、次の曲登録で測り直します。

/** 測ったが調を決められなかった曲に保存する値。NULL（未計測）と区別し、毎回の登録で測り直さないようにする。 */
const UNDETECTED_MUSIC_KEY = -1;
/** 測ったが歌の高さを決められなかった曲に保存する値（bpm の 0 と同じ扱い）。 */
const UNDETECTED_VOCAL_PITCH = 0;

/**
 * 1曲の調と歌の高さを測って保存し、その曲のアーティストの歌の高さを集計し直します。失敗しても例外は投げません。
 * @param {{analyzePitchFeatures:(filePath:string)=>Promise<{key:number|null,vocalPitch:number|null}>,
 * repository:{updatePitchFeatures:(soundHash:string,musicKey:number,vocalPitch:number)=>Promise<void>,refreshArtistVocalPitch:(artistId:string)=>Promise<number|null>},
 * filePath:string,soundHash:string,artistId?:string|null,logger?:{error:(...messages:unknown[])=>void}}} options
 * 解析関数、保存先、対象の曲（artistId はその曲の artist_id、アーティストの無い曲は null）、失敗を書き出すロガー。
 * @returns {Promise<{status:'saved',musicKey:number,vocalPitch:number}|{status:'failed'}>} 保存した値、または失敗。
 * 曲の値を保存した後のアーティストの集計の失敗は、ログに出すだけで saved を返します（次の全体登録の refreshStaleArtistVocalPitches で集計し直す）。
 */
async function measurePitchFeatures({ analyzePitchFeatures, repository, filePath, soundHash, artistId = null, logger = console }) {
  let saved;
  try {
    const { key, vocalPitch } = await analyzePitchFeatures(filePath);
    saved = { musicKey: key ?? UNDETECTED_MUSIC_KEY, vocalPitch: vocalPitch ?? UNDETECTED_VOCAL_PITCH };
    await repository.updatePitchFeatures(soundHash, saved.musicKey, saved.vocalPitch);
  } catch (error) {
    logger.error('Pitch feature analysis failed:', filePath, error);
    return { status: 'failed' };
  }
  if (artistId) {
    try {
      await repository.refreshArtistVocalPitch(artistId);
    } catch (error) {
      logger.error('Artist vocal pitch update failed:', artistId, error);
    }
  }
  return { status: 'saved', ...saved };
}

/**
 * 登録済みの曲がまだ調と歌の高さを測っていないかを判定します。
 * 列を足す前の DB の行（music_key が undefined）は、保存先が無いため測らない扱いにします。
 * @param {{music_key?:number|null}|null|undefined} sound sound_link の行。
 * @returns {boolean} music_key が NULL（未計測）の時だけ true。
 */
function needsPitchFeatureMeasurement(sound) {
  return sound?.music_key === null;
}

/**
 * 登録済みの曲の調と歌の高さだけを測る解析ジョブを作ります。音量と BPM は測り直しません。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @returns {{file_path:string,hash:string,pitch_features_only:true}} 解析キューへ積むジョブ。
 */
function pitchFeaturesOnlyJob(sound) {
  return { file_path: sound.data_link, hash: sound.sound_hash, pitch_features_only: true };
}

/**
 * 登録済みの曲の調と歌の高さの計測を解析キューへ積みます。積めなくても例外は投げず、次の曲登録で積み直します。
 * @param {{enqueueAudioProcessing:(job:{file_path:string,hash:string,pitch_features_only:true})=>Promise<number>}} redis 解析キュー。
 * @param {{sound_hash:string,data_link:string}} sound sound_link の行。
 * @param {{error:(...messages:unknown[])=>void}} [logger=console] 失敗を書き出すロガー。
 * @returns {Promise<boolean>} 積めた時は true。
 */
async function queuePitchFeatureMeasurement(redis, sound, logger = console) {
  try {
    await redis.enqueueAudioProcessing(pitchFeaturesOnlyJob(sound));
    return true;
  } catch (error) {
    logger.error('Could not queue pitch feature analysis:', sound.data_link, error);
    return false;
  }
}

/**
 * 曲を登録し直してアーティストが変わった時に、前のアーティストの歌の高さを集計し直します。失敗しても例外は投げません。
 * 新しいアーティストの値は、登録し直した曲の解析（Step2）が終わった時に集計し直されます。
 * @param {{refreshArtistVocalPitch:(artistId:string)=>Promise<number|null>}} repository 保存先。
 * @param {string|null|undefined} previousArtistId 登録し直す前の artist_id。
 * @param {string|null|undefined} currentArtistId 登録し直した後の artist_id。
 * @param {{error:(...messages:unknown[])=>void}} [logger=console] 失敗を書き出すロガー。
 * @returns {Promise<boolean>} 集計し直した時は true。
 */
async function refreshPreviousArtistVocalPitch(repository, previousArtistId, currentArtistId, logger = console) {
  if (!previousArtistId || previousArtistId === currentArtistId) {
    return false;
  }
  try {
    await repository.refreshArtistVocalPitch(previousArtistId);
    return true;
  } catch (error) {
    logger.error('Artist vocal pitch update failed:', previousArtistId, error);
    return false;
  }
}


/**
 * 古い値のまま残ったアーティストの歌の高さを、曲の歌の高さの中央値に直します。全体登録の最後に呼びます。失敗しても例外は投げません。
 * 曲を保存した後のアーティストの集計が失敗すると、曲は計測済みのため測り直されず、アーティストの値が古いまま残ります。
 * それを音源を解析し直さずに直します。
 * @param {{refreshStaleArtistVocalPitches:()=>Promise<string[]>}} repository 保存先。
 * @param {{error:(...messages:unknown[])=>void}} [logger=console] 失敗を書き出すロガー。
 * @returns {Promise<string[]>} 直した artist_id。失敗した時は空。
 */
async function refreshStaleArtistVocalPitches(repository, logger = console) {
  try {
    return await repository.refreshStaleArtistVocalPitches();
  } catch (error) {
    logger.error('Could not refresh stale artist vocal pitch:', error);
    return [];
  }
}

export {
  UNDETECTED_MUSIC_KEY,
  UNDETECTED_VOCAL_PITCH,
  measurePitchFeatures,
  needsPitchFeatureMeasurement,
  queuePitchFeatureMeasurement,
  refreshPreviousArtistVocalPitch,
  pitchFeaturesOnlyJob,
  refreshStaleArtistVocalPitches,
};
