<template>
    <div class="audio-list">
        <button
            v-for="(item, index) in visibleClips"
            :key="index"
            :class="audioItemClass(item)"
            @click.right.prevent="soundContext(item)"
            @click="click(item)">
            <SoundClipComponent :sound-clip="item" />
        </button>
        <LoadingListComponent v-show="isLoading" />
        <!-- この目印が画面に近づいたら、次の検索結果を表示する。 -->
        <div ref="moreSentinel" class="search-more-sentinel" aria-hidden="true"></div>
    </div>
</template>
<script>
import audio from '../../audio/AudioPlayer';
import { AudioPlayStateEnum } from '../../audio/enum/AudioPlayStateEnum';
import { AudioClip } from '../../audio/type/AudioClip';
import { BaseFrameWork, ContextMenu, MessageWindow } from '../../base';
import { UpdateSoundInfomationAction } from '../../page';
import { SoundSearchPageAction } from '../../api/SoundSearchPageAction';
import { SEARCH_PAGE_SIZE, SearchSession, queueBoundaryAction } from '../../utilization/searchPages.js';
import LoadingListComponent from '../common/LoadingListComponent.vue';
import SoundClipComponent from '../common/SoundClipComponent.vue';

/**
 * 検索 API の応答1件を AudioClip にする。
 * @param {Record<string, any>} response 検索 API の曲。
 * @param {number} index 検索結果の中の通し番号（AudioClip の no）。
 * @returns {AudioClip} 表示・再生に使う曲。
 */
function toAudioClip(response, index) {
  const audioClip = new AudioClip();
  audioClip.soundHash = response['sound_hash'];
  audioClip.title = response['title'];
  audioClip.artist = response['artist_name'];
  audioClip.album = response['album']['album_title'];
  audioClip.albumKey = response['album']['album_hash'];
  audioClip.artistKey = response['artist_id'];
  audioClip.no = index;
  return audioClip;
}

/**
 * 読み込んだ分の最後の曲で次へ進もうとして止まった後に、再生の順番の続きが届いたら、次の曲へ進む。
 * 聞き終えた・読めなかったときと、再生中に「次へ」を押したときは次の曲を再生し、止めている間に「次へ」を押したときは選ぶだけにする。
 * その後に利用者が再生・停止・曲の選び直しをした場合や、途中の曲を再生している場合は何もしない。
 * @param {number} previousLength 続きを足す前の再生の順番の曲数。
 */
function resumeAfterQueueBoundary(previousLength) {
  const action = queueBoundaryAction({
    pendingAdvance: audio.playList.pendingAdvance,
    playing: audio.currentPlayState === AudioPlayStateEnum.PLAY,
    currentPosition: audio.playList.findAudioClipPosition(audio.currentAudioClip),
    previousLength,
  });
  if (action === 'none') {
    return;
  }
  const next = audio.playList.next();
  if (!next) {
    return;
  }
  if (action === 'play') {
    audio.play(next);
    return;
  }
  // フッターの「次へ」と同じく、止めている間は曲を選ぶだけにする。
  audio.audio.currentTime = 0;
  audio.audioDeployment();
}

export default {
  name: 'SearchVue',
  components: {
    SoundClipComponent,
    LoadingListComponent
  },
  data() {
    return {
      // 読み込んだ検索結果。再生の順番にはこの全体を使う。
      soundClips: [],
      // 画面に出している件数。下まで見るたびに SEARCH_PAGE_SIZE 件ずつ増やす。
      visibleCount: 0,
      currentPlaySoundClip: audio.currentAudioClip,
      isLoading: false,
    };
  },
  computed: {
    visibleClips() {
      return this.soundClips.slice(0, this.visibleCount);
    }
  },
  watch: {
    $route(to, from) {
      if (to.query.SearchWord != from.query.SearchWord){
        this.startSearch();
      }
    }
  },
  created(){
    audio.eventSupport.addEventListener('audioSet', ()=>{
      this.currentPlaySoundClip = audio.currentAudioClip;
    });
    // 検索語ごとの SearchSession。画面を離れても、再生の順番がその検索の結果なら残りを読み続ける。
    this.session = null;
  },
  mounted() {
    this.observer = new IntersectionObserver((entries) => {
      // 通知は後から届くので、届いたときの位置でも近いかを確かめる。
      // 一覧が空だったときの通知が、最初の100件を出した後に届いて次のページまで読むのを防ぐ。
      if (entries.some((entry) => entry.isIntersecting) && this.isSentinelNear()) {
        this.showMore();
      }
    }, { rootMargin: '0px 0px 400px 0px' });
    this.observer.observe(this.$refs.moreSentinel);
    this.startSearch();
  },
  beforeUnmount() {
    this.observer?.disconnect();
    this.session = null;
  },
  methods: {
    startSearch() {
      const searchWord = this.$route.query.SearchWord;
      this.soundClips = [];
      this.visibleCount = 0;
      this.isLoading = false;
      if (searchWord === undefined) {
        this.session = null;
        return;
      }
      const action = new SoundSearchPageAction();
      const session = new SearchSession({
        fetchPage: (offset, limit) => action.execute(String(searchWord), offset, limit),
        toItem: toAudioClip,
        queue: audio.playList,
        // 画面が表示に使う配列（Vue が変化を追う）に直接足す。
        items: this.soundClips,
        // 再生の順番のために読んだ結果も、一覧の終わりが見えていれば続けて表示する。
        // 画面が自分で読んでいる間（isLoading）は、読み終えた showMore が表示するので何もしない。
        // ここでも表示すると、表示前の目印の位置を見て次のページまで読んでしまう。
        onAppend: () => {
          if (session === this.session && !this.isLoading && this.isSentinelNear()) {
            this.$nextTick(() => this.showMore());
          }
        },
        onQueueExtended: resumeAfterQueueBoundary,
      });
      this.session = session;
      this.showMore();
    },
    /**
     * 読み込み済みでまだ出していない結果があればそれを出し、無ければ次のページを読んで出す。
     * 足した後も目印が見えていれば（結果が画面に収まる間は）続けて出す。
     */
    async showMore() {
      const session = this.session;
      if (!session || this.isLoading) {
        return;
      }
      if (this.visibleCount >= this.soundClips.length) {
        if (!session.hasMore) {
          return;
        }
        this.isLoading = true;
        try {
          await session.load(SEARCH_PAGE_SIZE);
        } catch {
          // 読めなかったページは、次に下まで見たときに読み直す。
          return;
        } finally {
          if (session === this.session) {
            this.isLoading = false;
          }
        }
        if (session !== this.session) {
          return;
        }
      }
      this.visibleCount = Math.min(this.soundClips.length, this.visibleCount + SEARCH_PAGE_SIZE);
      await this.$nextTick();
      if (session === this.session && this.isSentinelNear()) {
        this.showMore();
      }
    },
    isSentinelNear() {
      const sentinel = this.$refs.moreSentinel;
      return Boolean(sentinel) && sentinel.getBoundingClientRect().top <= window.innerHeight + 400;
    },
    soundContext: (soundClip)=>{
      ContextMenu.contextMenu.destoryChildren();
      {
        let addNextSound = BaseFrameWork.createCustomElement('sw-libutton');
        addNextSound.menuItem.onclick=()=>{
          if (audio.currentAudioClip == undefined) {
            audio.playList.insertAudioClip(soundClip, 0);
            return;
          }
          audio.playList.appendAudioClipNext(soundClip);
        };
        addNextSound.menuItem.value = 'Add to playlist';
        ContextMenu.contextMenu.appendChild(addNextSound);
      }
      {
        let updateSoundData = BaseFrameWork.createCustomElement('sw-libutton');
        updateSoundData.menuItem.onclick=()=>{
          let updateSoundinfoAction = new UpdateSoundInfomationAction;
          updateSoundinfoAction.formDataMap.append('soundhash', soundClip.soundHash);
          updateSoundinfoAction.httpRequestor.addEventListener('success', ()=>{
            let messageWindow = new MessageWindow;
            messageWindow.value = `Updated sound infomation ${soundClip.artist} - ${soundClip.title}`;
            messageWindow.open();
            messageWindow.close(1000);
          });
          updateSoundinfoAction.execute();
        };
        updateSoundData.menuItem.value = 'Information update';
        ContextMenu.contextMenu.appendChild(updateSoundData);
      }
            
    },
    click(soundClip){
      if (ContextMenu.isVisible){
        return;
      }
      let audioBeforeClip = audio.currentAudioClip;
      // この検索を再生の順番の持ち主にする（残りを読んだら、この検索が再生の順番に足す）。
      if(!audio.playList.isSamePlaylist(this.soundClips) || audio.playList.owner !== this.session) {
        audio.playList.updatePlaylist(this.soundClips, this.session);
      }
      // 再生の順番を検索結果のすべての曲にするため、残りを読んで足す（画面に出す件数は増やさない）。
      this.session?.fillQueue();
      if(audioBeforeClip == null) {
        audio.play(soundClip);
        return;
      }
      if (audioBeforeClip.equals(soundClip)){
        if (audio.currentPlayState === AudioPlayStateEnum.PAUSE || audio.currentPlayState === AudioPlayStateEnum.STOP){
          audio.play();
        } else {
          if (audio.currentPlayState === AudioPlayStateEnum.PLAY || audio.currentPlayState !== AudioPlayStateEnum.STOP){
            audio.pause();
          }
        }
        return;
      } else {
        audio.play(soundClip);
      }
    },
    audioItemClass(soundClip) {
      if (this.currentPlaySoundClip == null){
        return 'audio-item';
      }
      return 'audio-item'+(this.currentPlaySoundClip.equals(soundClip)?' audio-list-nowplaying':'');
    }
  }
};
</script>

