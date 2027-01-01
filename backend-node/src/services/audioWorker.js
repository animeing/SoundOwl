import { measureBpm } from './bpmMeasurement.js';
import { measurePitchFeatures } from './pitchFeatureMeasurement.js';
import { measureEnergyFeatures } from './energyFeatureMeasurement.js';

/**
 * 解析キューに積まれる1件のジョブ。
 * @typedef {object} AudioAnalysisJob
 * @property {string} file_path 解析する音声ファイルのパス。
 * @property {string} hash 曲の sound_hash。
 * @property {boolean} [bpm_only] true の時は、登録済みで BPM が未計測の曲として、音量は測り直さず BPM だけを測る。
 * @property {boolean} [pitch_features_only] true の時は、登録済みで調と歌の高さが未計測の曲として、音量と BPM は測り直さず調と歌の高さだけを測る。
 * @property {boolean} [energy_features_only] true の時は、登録済みで音の詰まり具合・勢いの変化・明るさが未計測の曲として、それだけを測る。
 */

/**
 * 曲のテンポを解析する関数。ffmpeg が音声を読めない時は reject する。
 * @callback AnalyzeBpm
 * @param {string} filePath 解析する音声ファイルのパス。
 * @returns {Promise<{bpm:number|null}>} 推定した BPM。拍が見つからない曲は null。
 */

/**
 * 曲の調と歌の高さを解析する関数（audio/pitchFeatures.js の analyzePitchFeatures）。ffmpeg が音声を読めない時は reject する。
 * @callback AnalyzePitchFeatures
 * @param {string} filePath 解析する音声ファイルのパス。
 * @returns {Promise<{key:number|null,vocalPitch:number|null}>} 調の番号と歌の高さ（MIDI の音番号）。決められない曲はそれぞれ null。
 */

/**
 * 曲の音の詰まり具合・勢いの変化・明るさを解析する関数（audio/energyFeatures.js の analyzeEnergyFeatures）。ffmpeg が音声を読めない時は reject する。
 * @callback AnalyzeEnergyFeatures
 * @param {string} filePath 解析する音声ファイルのパス。
 * @returns {Promise<{onsetRate:number|null,loudnessRange:number|null,brightness:number|null}>} 1秒あたりの打撃音の数、音量の幅（LU）、
 * 1500 Hz より高い音の割合。決められない曲はそれぞれ null。
 */

/**
 * 音量を解析する関数（audio/ffmpeg.js の analyzeLoudness）。ffmpeg が音声を読めない時は reject する。
 * @callback AnalyzeLoudness
 * @param {string} filePath 解析する音声ファイルのパス。
 * @returns {Promise<{mean_volume:number|null,max_volume:number|null,raw:string}>} 平均音量・最大音量（dB、取れない時は null）と ffmpeg の出力。
 */

/**
 * 解析キュー（redis/soundRedis.js の SoundRedis）のうち、ワーカーが使う操作。
 * @typedef {object} AudioAnalysisQueue
 * @property {(timeoutSeconds:number)=>Promise<AudioAnalysisJob|null>} popAudioProcessing ジョブを1件取り出して処理中にする。待っても無ければ null。
 * @property {(job:AudioAnalysisJob)=>Promise<void>} acknowledgeAudioProcessing 処理を終えたジョブを処理中から消す。
 * @property {(job:AudioAnalysisJob)=>Promise<void>} requeueAudioProcessing 処理中のジョブを待ちへ戻す。
 */

/**
 * 曲の保存先（db/soundOwlRepository.js の SoundOwlRepository）のうち、ワーカーが使う操作。
 * @typedef {object} AudioAnalysisSoundStore
 * @property {(soundHash:string)=>Promise<{sound_hash:string,data_link:string,artist_id?:string|null}|null>} findSoundByHash sound_hash の曲を取得する。無ければ null。
 * @property {(soundHash:string,meanVolume:number)=>Promise<void>} updateLoudness 平均音量（loudness_target）を保存する。
 * @property {(soundHash:string,bpm:number)=>Promise<void>} [updateBpm] BPM を保存する。analyzeBpm を渡す時に必要。
 * @property {(soundHash:string,musicKey:number,vocalPitch:number)=>Promise<void>} [updatePitchFeatures] 調と歌の高さを保存する。analyzePitchFeatures を渡す時に必要。
 * @property {(artistId:string)=>Promise<void>} [refreshArtistVocalPitch] アーティストの歌の高さを集計し直す。analyzePitchFeatures を渡す時に必要。
 * @property {(soundHash:string,onsetRate:number,loudnessRange:number,brightness:number)=>Promise<void>} [updateEnergyFeatures]
 * 音の詰まり具合・勢いの変化・明るさを保存する。analyzeEnergyFeatures を渡す時に必要。
 */

/**
 * 登録失敗の記録先（db/registrationFailureStore.js の RegistrationFailureStore）のうち、ワーカーが使う操作。
 * @typedef {object} AudioAnalysisFailureStore
 * @property {(step:number,target:string,reason:string)=>Promise<void>} record 段階 step で target の処理に失敗したことを記録する。
 * @property {(step:number,target:string)=>Promise<void>} resolve 段階 step の target の失敗の記録を消す。
 */

/**
 * 解析中の状態を知らせ、設定画面からの DB の切り替えとぶつからないようにする仕組み（lockService）。
 * @typedef {object} AudioAnalysisLock
 * @property {()=>()=>void} beginStep2 解析の開始を知らせ、終了を知らせる関数を返す。
 * @property {()=>((()=>void)|null)} [enterDatabaseWork] ジョブを取り出す前に DB を使う作業の開始を記録し、終了を知らせる関数を返す。DB の切り替え中は null を返し、その間はジョブを取り出さない。
 */

/**
 * 解析ワーカーに渡す部品。
 * @typedef {object} AudioWorkerDependencies
 * @property {AudioAnalysisQueue} redis 解析キュー。
 * @property {AudioAnalysisSoundStore} repository 曲の保存先。
 * @property {AnalyzeLoudness} analyzeLoudness 音量を解析する関数。
 * @property {AnalyzeBpm|null} [analyzeBpm=null] 渡すと、音量の解析に続けて曲のテンポ（BPM）も測って保存する。
 * bpm_only の付いたジョブ（AudioAnalysisJob）では、音量は測り直さず BPM だけを測る。null の時は BPM を測らない。
 * @property {AnalyzePitchFeatures|null} [analyzePitchFeatures=null] 渡すと、BPM に続けて曲の調と歌の高さも測って保存し、アーティストの歌の高さを集計し直す。
 * pitch_features_only の付いたジョブでは、音量と BPM は測り直さず調と歌の高さだけを測る。null の時は調と歌の高さを測らない。
 * @property {AnalyzeEnergyFeatures|null} [analyzeEnergyFeatures=null] 渡すと、調と歌の高さに続けて曲の音の詰まり具合・勢いの変化・明るさも測って保存する。
 * energy_features_only の付いたジョブでは、それだけを測る。null の時は測らない。
 * @property {AudioAnalysisFailureStore|null} [failureStore=null] 登録失敗の記録先。
 * @property {AudioAnalysisLock|null} [lockService=null] 解析中の状態を知らせ、設定画面からの DB の切り替えとぶつからないようにする仕組み。
 * @property {(()=>void)|null} [onDataChanged=null] 解析済み曲数が変わった直後に呼び、WebSocket で件数を画面へ届けるために使う。
 */

/** Process claimed audio jobs and keep unfinished work recoverable. */
class AudioWorker {
  /**
   * @param {AudioWorkerDependencies} dependencies 解析ワーカーが使う部品。各部品の型は AudioWorkerDependencies を参照。
   */
  constructor({
    redis, repository, analyzeLoudness, analyzeBpm = null, analyzePitchFeatures = null, analyzeEnergyFeatures = null,
    failureStore = null, lockService = null, onDataChanged = null,
  }) {
    this.redis = redis;
    this.repository = repository;
    this.analyzeLoudness = analyzeLoudness;
    this.analyzeBpm = analyzeBpm;
    this.analyzePitchFeatures = analyzePitchFeatures;
    this.analyzeEnergyFeatures = analyzeEnergyFeatures;
    this.failureStore = failureStore;
    this.lockService = lockService;
    this.onDataChanged = onDataChanged;
  }

  /**
   * Claim one job unless the DB connection is being switched from the settings page.
   * The DB work is recorded before the claim, so a switch waits for this job instead of
   * letting it read the old DB and write the new one.
   */
  async processOne(timeoutSeconds = 5) {
    const leaveDatabase = this.lockService?.enterDatabaseWork ? this.lockService.enterDatabaseWork() : () => {};
    if (!leaveDatabase) return { status: 'idle' };
    try {
      return await this.processClaimedJob(timeoutSeconds);
    } finally {
      leaveDatabase();
    }
  }

  /** Claim one job. A crash leaves it in the processing list for startup recovery. */
  async processClaimedJob(timeoutSeconds) {
    /** @type {AudioAnalysisJob|null} */
    const job = await this.redis.popAudioProcessing(timeoutSeconds);
    if (!job) return { status: 'idle' };

    let acknowledged = false;
    const acknowledge = async () => {
      await this.redis.acknowledgeAudioProcessing(job);
      acknowledged = true;
    };
    const release = job.hash && job.file_path && this.lockService?.beginStep2
      ? this.lockService.beginStep2() : () => {};
    try {
      if (!job.hash || !job.file_path) {
        await acknowledge();
        return { status: 'invalid' };
      }
      const sound = await this.repository.findSoundByHash(job.hash);
      if (!sound || sound.data_link !== job.file_path) {
        await acknowledge();
        return { status: 'not_found' };
      }

      // 登録済みの曲の1項目だけを測るジョブは、測り終えたらここで1回だけ確認する。
      const measuredOnly = await this.runMeasurementOnlyJob(job, sound);
      if (measuredOnly) {
        await acknowledge();
        return measuredOnly;
      }

      let loudness;
      try {
        loudness = await this.analyzeLoudness(job.file_path);
        if (loudness.mean_volume !== null) {
          await this.repository.updateLoudness(job.hash, loudness.mean_volume);
          try {
            this.onDataChanged?.();
          } catch (notifyError) {
            console.error('Analysis count notification failed:', notifyError);
          }
        }
      } catch (error) {
        await this.failureStore?.record(2, job.file_path, 'Could not analyze or save audio loudness.');
        await acknowledge();
        throw error;
      }
      // BPM・調・歌の高さ・音の詰まり具合・勢いの変化・明るさは付加情報のため、測れなくても音量の結果や登録失敗の記録には影響させない。
      await this.measureBpm(job);
      await this.measurePitchFeatures(job, sound);
      await this.measureEnergyFeatures(job);
      if (loudness.mean_volume === null) {
        await this.failureStore?.record(2, job.file_path, 'Could not analyze audio loudness.');
        await acknowledge();
        return { status: 'failed' };
      }
      await this.failureStore?.resolve(2, job.file_path);
      await acknowledge();
      return { status: 'updated', mean_volume: loudness.mean_volume };
    } catch (error) {
      if (!acknowledged) {
        try {
          await this.redis.requeueAudioProcessing(job);
        } catch (requeueError) {
          // The processing list still holds the claim for the next startup recovery.
          console.error('Could not requeue audio processing job:', requeueError);
        }
      }
      throw error;
    } finally {
      release();
    }
  }

  /**
   * 登録済みの曲の1項目だけを測るジョブ（bpm_only・pitch_features_only・energy_features_only）なら、その項目を測って結果を返します。
   * 音量などほかの項目は測り直しません。測れなくても列は NULL のまま残り、次の全体登録で積み直されます。
   * 印が複数付いたジョブは、下の順で最初の印の項目だけを測ります（今までの判定の順と同じ）。
   * @param {AudioAnalysisJob} job 解析ジョブ。
   * @param {{artist_id?:string|null}} sound ジョブの曲の sound_link の行。
   * @returns {Promise<Record<string, unknown>|null>} 呼び出し元が返す結果。通常のジョブ（印なし）は null。
   */
  async runMeasurementOnlyJob(job, sound) {
    if (job.energy_features_only) {
      const result = await this.measureEnergyFeatures(job);
      return result.status === 'saved'
        ? { status: 'energy_features_updated', onsetRate: result.onsetRate, loudnessRange: result.loudnessRange, brightness: result.brightness }
        : { status: 'energy_features_failed' };
    }
    if (job.pitch_features_only) {
      const result = await this.measurePitchFeatures(job, sound);
      return result.status === 'saved'
        ? { status: 'pitch_features_updated', musicKey: result.musicKey, vocalPitch: result.vocalPitch }
        : { status: 'pitch_features_failed' };
    }
    if (job.bpm_only) {
      const result = await this.measureBpm(job);
      return result.status === 'saved' ? { status: 'bpm_updated', bpm: result.bpm } : { status: 'bpm_failed' };
    }
    return null;
  }

  /**
   * ジョブの曲の BPM を測って保存します。例外は投げません。
   * @param {AudioAnalysisJob} job 解析ジョブ。
   * @returns {Promise<{status:'saved',bpm:number}|{status:'failed'}>} 保存した値、または失敗（解析関数が無い場合も失敗）。
   */
  async measureBpm(job) {
    if (!this.analyzeBpm) {
      return { status: 'failed' };
    }
    return measureBpm({ analyzeBpm: this.analyzeBpm, repository: this.repository, filePath: job.file_path, soundHash: job.hash });
  }

  /**
   * ジョブの曲の調と歌の高さを測って保存し、その曲のアーティストの歌の高さを集計し直します。例外は投げません。
   * @param {AudioAnalysisJob} job 解析ジョブ。
   * @param {{artist_id?:string|null}} sound ジョブの曲の sound_link の行。
   * @returns {Promise<{status:'saved',musicKey:number,vocalPitch:number}|{status:'failed'}>} 保存した値、または失敗（解析関数が無い場合も失敗）。
   */
  async measurePitchFeatures(job, sound) {
    if (!this.analyzePitchFeatures) {
      return { status: 'failed' };
    }
    return measurePitchFeatures({
      analyzePitchFeatures: this.analyzePitchFeatures,
      repository: this.repository,
      filePath: job.file_path,
      soundHash: job.hash,
      artistId: sound.artist_id,
    });
  }

  /**
   * ジョブの曲の音の詰まり具合・勢いの変化・明るさを測って保存します。例外は投げません。
   * @param {AudioAnalysisJob} job 解析ジョブ。
   * @returns {Promise<{status:'saved',onsetRate:number,loudnessRange:number,brightness:number}|{status:'failed'}>} 保存した値、または失敗（解析関数が無い場合も失敗）。
   */
  async measureEnergyFeatures(job) {
    if (!this.analyzeEnergyFeatures) {
      return { status: 'failed' };
    }
    return measureEnergyFeatures({
      analyzeEnergyFeatures: this.analyzeEnergyFeatures,
      repository: this.repository,
      filePath: job.file_path,
      soundHash: job.hash,
    });
  }
}

export { AudioWorker };