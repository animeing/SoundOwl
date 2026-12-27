import { BaseFrameWork, MessageWindow, setTitle } from '../base';
import { AudioPlayStateEnum } from './enum/AudioPlayStateEnum';
import { conversionToWav } from './conversionToWav';
import { isConversionSource, playConvertedSound } from './wavFallback';

/**
 * AudioPlayerから再生制御の責務を分離したコントローラー。
 *
 * AudioPlayerインスタンスを参照し、再生状態の遷移、
 * 再生対象の差し替え、再生開始前の準備処理を実行する。
 */
export class AudioPlaybackController {
  /**
   * @param {import('./AudioPlayer').default} audioPlayer
   */
  constructor(audioPlayer) {
    /**
     * 再生処理を委譲する対象のAudioPlayer。
     * @type {import('./AudioPlayer').default}
     */
    this.audioPlayer = audioPlayer;
    /**
     * 最後に受け付けた再生・一時停止・停止・曲の差し替えの番号。
     * 古い再生要求の準備完了や失敗が、後の操作の状態を書き換えないようにする（#464）。
     * @type {number}
     */
    this.playRequestId = 0;
  }

  /**
   * 現在のオーディオクリップを差し替え、必要な再配置処理を行う。
   *
   * @param {import('./type/AudioClip').AudioClip} setAudioClip
   */
  setCurrentAudioClip(setAudioClip){
    if(this.audioPlayer.playList.currentAudioClip === setAudioClip || setAudioClip == undefined){
      return;
    }
    this.audioPlayer.playList.currentAudioClip = setAudioClip;
    this.cancelPendingPlay();
    this.audioDeployment();
  }

  /**
   * Audio要素へsrcを反映し、関連イベント発火とエフェクト初期化を行う。
   */
  audioDeployment(){
    this.audioPlayer.eventSupport.dispatchEvent(new CustomEvent('audioSet'));
    this.audioPlayer.audio.src = this.audioPlayer.playList.currentAudioClip.src;
    this.audioPlayer.exAudioEffect.reset();
  }

  /**
   * 指定クリップ（未指定時は現在クリップ）を再生する。
   *
   * 必要に応じてプレイリスト更新と音源準備を行い、
   * 準備完了後に再生状態をPLAYへ遷移させる。
   *
   * @param {import('./type/AudioClip').AudioClip | undefined} audioClip
   */
  play(audioClip = undefined){
    if(this.audioPlayer.audioEffectManager.audioContext == null) {
      this.audioPlayer.initalize();
    }
    if(audioClip == undefined && this.audioPlayer.playList.currentAudioClip == undefined) {
      return;
    }
    // 再生し直したら、検索結果の区切りで止まっていた「次へ」は済んだものとする（#477）。
    this.audioPlayer.playList.pendingAdvance = null;
    this.audioPlayer.audioPlayStateAction.lockEventTarget.action('setStopUpdate');
    if(audioClip != undefined && this.audioPlayer.playList.findAudioClipPosition(audioClip) == -1) {
      this.audioPlayer.playList.appendAudioClipNext(audioClip);
      this.audioPlayer.playList.currentAudioClip = audioClip;
      this.audioDeployment();
    } else if( audioClip != undefined && (this.audioPlayer.playList.currentAudioClip == undefined || !this.audioPlayer.playList.currentAudioClip.equals(audioClip))) {
      this.audioPlayer.playList.currentAudioClip = audioClip;
      this.audioDeployment();
    } else if(audioClip != undefined && audioClip.equals(this.audioPlayer.playList.currentAudioClip)) {
      this.audioDeployment();
    }

    const requestId = ++this.playRequestId;
    BaseFrameWork.waitForValue(
      ()=>{
        if(this.audioPlayer.loudnessNormalize.soundClip == null) {
          return null;
        }
        return this.audioPlayer.loudnessNormalize.soundClip.src;
      },
      this.audioPlayer.playList.currentAudioClip.src,
      2e5).
      then(()=>{
        if(requestId !== this.playRequestId) {
          // 準備の間に別の曲の再生・一時停止・停止を受け付けた。古い要求では鳴らさない（#464）。
          return;
        }
        setTitle(this.audioPlayer.playList.currentAudioClip.title);
        // 押した時点の表示は今までどおり再生中にする。鳴らなかったときは playFailed で一時停止に戻す（#464）。
        const playPromise = this.audioPlayer.audio.play();
        this.audioPlayer.audioPlayStateAction.currentPlayState = AudioPlayStateEnum.PLAY;
        this.audioPlayer.eventSupport.dispatchEvent(new CustomEvent('play'));
        // 鳴り始めるまで待たない。待つと finally の更新処理の再開が遅れ、読み込みが止まった曲を飛ばせなくなる。
        Promise.resolve(playPromise).catch((error)=>this.playFailed(requestId, error));
      }, (error)=>this.playFailed(requestId, error)).
      finally(()=>{
        this.audioPlayer.audioPlayStateAction.lockEventTarget.action('setUpdate');
      });
  }

  /**
   * 準備中の再生要求を取り消す（#464）。準備や変換が済んでも、その要求では鳴らさない。
   */
  cancelPendingPlay(){
    this.playRequestId += 1;
  }

  /**
   * 再生要求が鳴らずに終わったとき、表示を一時停止に戻して知らせる（#464）。
   *
   * 後から別の再生・一時停止・停止・曲の差し替えを受け付けていれば、その操作の状態を残して何もしない。
   * 直接再生できない形式は、ここで WAV への変換を始めて、変換した音を鳴らす（一時停止にはしない）。
   * 再生の失敗から始めるので、変換中に一時停止して再生し直した場合や、変換済みの曲を選び直した場合も鳴る。
   * 曲の差し替えなどで再生が中断された（AbortError）だけのときは、知らせずに一時停止に戻す。
   *
   * @param {number} requestId 失敗した再生要求の番号。
   * @param {unknown} error audio.play()・再生準備・WAV への変換の失敗理由。
   */
  playFailed(requestId, error){
    if(requestId !== this.playRequestId) {
      return;
    }
    if(this.canPlayAfterConversion(error)) {
      playConvertedSound(this.audioPlayer, conversionToWav);
      return;
    }
    if(!this.audioPlayer.audio.paused) {
      this.audioPlayer.audio.pause();
    }
    this.audioPlayer.audioPlayStateAction.currentPlayState = AudioPlayStateEnum.PAUSE;
    this.audioPlayer.eventSupport.dispatchEvent(new CustomEvent('pause'));
    if(error?.name === 'AbortError') {
      return;
    }
    this.showPlayFailureNotice(error);
  }

  /**
   * 直接再生できない形式で、WAV に変換すれば鳴らせる失敗か判定する。
   * @param {unknown} error audio.play() の失敗理由。
   * @returns {boolean} 変換して鳴らす場合は true。
   */
  canPlayAfterConversion(error){
    return error?.name === 'NotSupportedError' && isConversionSource(this.audioPlayer.audio.src);
  }

  /**
   * 再生できなかったことを利用者に知らせる。
   * @param {unknown} error 失敗理由。ブラウザに止められた（NotAllowedError）ときは、押し直すよう案内する。
   */
  showPlayFailureNotice(error){
    const notice = new MessageWindow;
    notice.value = error?.name === 'NotAllowedError'
      ? 'The browser blocked playback. Press play again.'
      : 'Could not play this sound.';
    notice.setAttribute('role', 'alert');
    notice.open();
    notice.close(4500);
  }

  /**
   * 再生を一時停止し、再生状態をPAUSEへ遷移させる。
   */
  pause(){
    this.cancelPendingPlay();
    this.audioPlayer.audio.pause();
    this.audioPlayer.audioPlayStateAction.currentPlayState = AudioPlayStateEnum.PAUSE;
    this.audioPlayer.eventSupport.dispatchEvent(new CustomEvent('pause'));
  }

  /**
   * 再生を停止し、再生位置を先頭へ戻してSTOPへ遷移させる。
   */
  stop(){
    if(this.audioPlayer.audio.src == null){
      return;
    }
    this.cancelPendingPlay();
    this.audioPlayer.audio.pause();
    this.audioPlayer.audio.currentTime = 0;
    // 利用者が止めたら、検索結果の区切りで止まっていた「次へ」も取り消す（#477）。
    this.audioPlayer.playList.pendingAdvance = null;
    this.audioPlayer.audioPlayStateAction.currentPlayState = AudioPlayStateEnum.STOP;
    this.audioPlayer.eventSupport.dispatchEvent(new CustomEvent('stop'));
  }
}
