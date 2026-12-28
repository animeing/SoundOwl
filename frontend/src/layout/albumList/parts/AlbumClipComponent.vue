<template>
    <div>
        <div class="album">
            <v-img
                loading="lazy"
                aspect-ratio="1"
                :width="albumWidth"
                :height="albumHeight"
                :src="createImageSrc(albumClip.album_key)">
                <template v-slot:placeholder>
                  <div class="d-flex align-center justify-center fill-height">
                    <v-progress-circular
                      color="grey-lighten-4"
                      indeterminate
                    ></v-progress-circular>
                  </div>
                </template>
            </v-img>
        </div>
        <div class="layout-box">
            <p
                class="audio-title text-break"
                :data-hint="albumClip.title">
                {{ albumClip.title }}
            </p>
            <div
                class="audio-uploader artist-chips d-flex flex-wrap ga-1"
                :data-hint="artistNames">
                <NameChip
                    v-for="artistName in artistNameList"
                    :key="artistName"
                    :label="artistName"
                    icon="mdi-account-music" />
            </div>
        </div>
    </div>    
</template>
<script>
import { BASE } from '../../../utilization/path';
import { albumArtistNameList, albumArtistNames } from './albumArtistNames.js';
import NameChip from '../../common/NameChip.vue';

const isMobile = () =>
  typeof window !== 'undefined' &&
  window.matchMedia('(max-width: 600px)').matches;

export default {
  name : 'AlbumClipComponent',
  components: {
    NameChip,
  },
  props:{
    'albumClip':{
      require: true,
    },
    albumHeight: {
      type: Number,
      default: () => (isMobile() ? 85 : 170),
    },
    albumWidth: {
      type: Number,
      default: () => (isMobile() ? 99 : 199),
    },
  },
  computed: {
    /**
     * アルバムに収録された曲のアーティスト名です。1 人ずつチップにします。
     * チップはリンクにせず、押すと行全体と同じくアルバムを開きます。
     * @returns {string[]}
     */
    artistNameList() {
      return albumArtistNameList(this.albumClip);
    },
    /**
     * アルバムに収録された曲のアーティスト名を並べた表示文字列です。
     * オムニバスのように曲ごとにアーティストが違うアルバムでも全員を表示し、
     * artists を返さない応答では従来どおり代表アーティストだけを表示します。
     * @returns {string}
     */
    artistNames() {
      return albumArtistNames(this.albumClip);
    }
  },
  methods:{
    createImageSrc(albumKey) {
      return `${BASE.HOME}img/album_art?media_hash=`+albumKey;
    }
  },
};
</script>
<style scoped>
.album {
  border: 1px solid var(--itemfcbgcolor);
  display: inline;
  width: 199px;
}
/*
 * 上の余白は Vuetify の mt-1 では付かない。古い共通リセット（css/style.css）が div の margin を
 * レイヤー外で 0 にしており、レイヤー内の Vuetify のクラスより優先されるため。
 */
.artist-chips {
  margin-top: 4px;
}
@media (max-width: 600px) {
  .album {
    width: 99px;
  }
}
/*
 * 名前の欄を画像の右の残りの幅まで縮める。既定（min-width: auto）では長い名前の幅より狭くならず、
 * 行の幅からはみ出す。Vuetify には min-width: 0 にするクラスが無いため、ここで書く。
 */
.layout-box {
  min-width: 0;
}
</style>

