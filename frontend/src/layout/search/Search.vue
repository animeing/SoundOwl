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
import { SEARCH_PAGE_SIZE, SearchResultPager } from '../../utilization/searchPages.js';
import LoadingListComponent from '../common/LoadingListComponent.vue';
import SoundClipComponent from '../common/SoundClipComponent.vue';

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
    // 再生中に検索語を変えると古い検索の続きを読まないよう、検索ごとに pager を作り直す。
    this.pager = null;
  },
  mounted() {
    this.observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        this.showMore();
      }
    }, { rootMargin: '0px 0px 400px 0px' });
    this.observer.observe(this.$refs.moreSentinel);
    this.startSearch();
  },
  beforeUnmount() {
    this.observer?.disconnect();
    this.pager = null;
  },
  methods: {
    startSearch() {
      const searchWord = this.$route.query.SearchWord;
      this.soundClips = [];
      this.visibleCount = 0;
      this.isLoading = false;
      if (searchWord === undefined) {
        this.pager = null;
        return;
      }
      const action = new SoundSearchPageAction();
      this.pager = new SearchResultPager((offset, limit) => action.execute(String(searchWord), offset, limit));
      this.showMore();
    },
    /**
     * 読み込み済みでまだ出していない結果があればそれを出し、無ければ次のページを読んで出す。
     * 足した後も目印が見えていれば（結果が画面に収まる間は）続けて出す。
     */
    async showMore() {
      const pager = this.pager;
      if (!pager || this.isLoading) {
        return;
      }
      if (this.visibleCount >= this.soundClips.length) {
        // 再生の順番のために残りを読んでいる間は、そちらが結果を足すので、ここでは読まない。
        if (!pager.hasMore || this.queueFillingPager === pager) {
          return;
        }
        this.isLoading = true;
        try {
          const page = await pager.loadNext(SEARCH_PAGE_SIZE);
          if (pager !== this.pager) {
            return;
          }
          this.appendClips(page);
        } catch {
          // 読めなかったページは、次に下まで見たときに読み直す。
          return;
        } finally {
          if (pager === this.pager) {
            this.isLoading = false;
          }
        }
      }
      this.visibleCount = Math.min(this.soundClips.length, this.visibleCount + SEARCH_PAGE_SIZE);
      await this.$nextTick();
      if (pager === this.pager && this.isSentinelNear()) {
        this.showMore();
      }
    },
    isSentinelNear() {
      const sentinel = this.$refs.moreSentinel;
      return Boolean(sentinel) && sentinel.getBoundingClientRect().top <= window.innerHeight + 400;
    },
    /** 検索 API の応答を AudioClip にして、検索結果の末尾に足す。no は検索結果の中の通し番号。 */
    appendClips(page) {
      const clips = page.map((response, index) => {
        const audioClip = new AudioClip();
        audioClip.soundHash = response['sound_hash'];
        audioClip.title = response['title'];
        audioClip.artist = response['artist_name'];
        audioClip.album = response['album']['album_title'];
        audioClip.albumKey = response['album']['album_hash'];
        audioClip.artistKey = response['artist_id'];
        audioClip.no = this.soundClips.length + index;
        return audioClip;
      });
      this.soundClips.push(...clips);
    },
    /**
     * 検索結果から再生したとき、まだ読んでいない結果を順に読み、再生の順番の末尾に足す。
     * 今までどおり、検索結果のすべての曲を順に再生できるようにする（画面に出す件数は増やさない）。
     * 途中で別の再生の順番に切り替わったら、そちらには足さない。
     */
    async fillQueue() {
      const pager = this.pager;
      if (!pager || !pager.hasMore || this.queueFillingPager === pager) {
        return;
      }
      // 残りを読んでいる検索。検索語を変えたら別の pager になるので、新しい検索の読み込みは止めない。
      this.queueFillingPager = pager;
      try {
        // 画面のための読み込みが途中なら、その結果が足されるのを待ってから続きを読む（同じページを2回足さない）。
        // 待つ前に再生の順番がこの検索結果だったなら、待つ間に足されたページも再生の順番に足す。
        const queuedCount = this.soundClips.length;
        const queueFollowedSearch = audio.playList.isSamePlaylist(this.soundClips);
        await pager.pending?.catch(() => {});
        if (pager !== this.pager) {
          return;
        }
        if (queueFollowedSearch && this.soundClips.length > queuedCount
          && audio.playList.isSamePlaylist(this.soundClips.slice(0, queuedCount))) {
          audio.playList.updatePlaylist(this.soundClips);
        }
        await pager.loadAll((page) => {
          if (pager !== this.pager) {
            return false;
          }
          const queueFollowsSearch = audio.playList.isSamePlaylist(this.soundClips);
          this.appendClips(page);
          if (queueFollowsSearch) {
            audio.playList.updatePlaylist(this.soundClips);
          }
          if (this.isSentinelNear()) {
            this.$nextTick(() => this.showMore());
          }
          return true;
        });
      } catch {
        // 読めなかった残りは、読めた分までを再生の順番にしたままにする。
      } finally {
        if (this.queueFillingPager === pager) {
          this.queueFillingPager = null;
        }
      }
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
      if(!audio.playList.isSamePlaylist(this.soundClips)) {
        audio.playList.updatePlaylist(this.soundClips);
      }
      this.fillQueue();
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

