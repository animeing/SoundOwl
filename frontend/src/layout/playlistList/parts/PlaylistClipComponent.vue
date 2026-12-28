<template>
    <div>
        <div class="album">
            <v-img
                loading="lazy"
                aspect-ratio="1"
                :width="albumWidth"
                :height="albumHeight"
                :src="createImageSrc(playlist.play_list)">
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
                :data-hint="playlist.play_list">
                {{ playlist.play_list }}
            </p>
            <p class="audio-uploader">
                <span
                    class="audio-infomation"
                    :data-hint="playlist.sound_count">{{ playlist.sound_count }} {{ playlist.sound_count === 1 ? 'sound' : 'sounds' }}</span>
            </p>
        </div>
    </div>
</template>
<script>
import { BASE } from '../../../utilization/path';

const isMobile = () =>
  typeof window !== 'undefined' &&
  window.matchMedia('(max-width: 600px)').matches;

export default {
  name: 'PlaylistClipComponent',
  props: {
    playlist: {
      type: Object,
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
  methods: {
    /**
     * プレイリストの代表画像の URL を作る。名前の & + # % などがそのまま入ると別の名前として届くため、
     * URL 用にエンコードする（#585）。
     * @param {string} playlistName プレイリスト名。
     * @returns {string} 代表画像の URL。
     */
    createImageSrc(playlistName) {
      return `${BASE.HOME}img/playlist_art?playlist=${encodeURIComponent(playlistName)}`;
    },
  },
};
</script>
<style scoped>
.album {
  border: 1px solid var(--itemfcbgcolor);
  display: inline;
  width: 199px;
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
