import { measureBpm } from './bpmMeasurement.js';

/**
 * 解析キューに積まれる1件のジョブ。
 * @typedef {object} AudioAnalysisJob
 * @property {string} file_path 解析する音声ファイルのパス。
 * @property {string} hash 曲の sound_hash。
 * @property {boolean} [bpm_only] true の時は、登録済みで BPM が未計測（または前の方式で 0）の曲として、音量は測り直さず BPM だけを測る。
 */

/**
 * 曲のテンポを解析する関数。ffmpeg が音声を読めない時は reject する。
 * @callback AnalyzeBpm
 * @param {string} filePath 解析する音声ファイルのパス。
 * @returns {Promise<{bpm:number|null}>} 推定した BPM。拍が見つからない曲は null。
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
 * @property {(soundHash:string)=>Promise<{sound_hash:string,data_link:string}|null>} findSoundByHash sound_hash の曲を取得する。無ければ null。
 * @property {(soundHash:string,meanVolume:number)=>Promise<void>} updateLoudness 平均音量（loudness_target）を保存する。
 * @property {(soundHash:string,bpm:number,version:number)=>Promise<void>} [updateBpm] BPM と測った方式の版を保存する。analyzeBpm を渡す時に必要。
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
 * @property {AudioAnalysisFailureStore|null} [failureStore=null] 登録失敗の記録先。
 * @property {AudioAnalysisLock|null} [lockService=null] 解析中の状態を知らせ、設定画面からの DB の切り替えとぶつからないようにする仕組み。
 * @property {(()=>void)|null} [onDataChanged=null] 解析済み曲数が変わった直後に呼び、WebSocket で件数を画面へ届けるために使う。
 */

/** Process claimed audio jobs and keep unfinished work recoverable. */
class AudioWorker {
  /**
   * @param {AudioWorkerDependencies} dependencies 解析ワーカーが使う部品。各部品の型は AudioWorkerDependencies を参照。
   */
  constructor({ redis, repository, analyzeLoudness, analyzeBpm = null, failureStore = null, lockService = null, onDataChanged = null }) {
    this.redis = redis;
    this.repository = repository;
    this.analyzeLoudness = analyzeLoudness;
    this.analyzeBpm = analyzeBpm;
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

      if (job.bpm_only) {
        // 音量は登録時に測り終えているため、BPM だけを測る。測れなくても列は NULL のまま残り、次の登録で積み直す。
        const result = await this.measureBpm(job);
        await acknowledge();
        return result.status === 'saved' ? { status: 'bpm_updated', bpm: result.bpm } : { status: 'bpm_failed' };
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
      // BPM は付加情報のため、測れなくても音量の結果や登録失敗の記録には影響させない。
      await this.measureBpm(job);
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
}

export { AudioWorker };