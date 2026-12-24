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
                class="audio-title"
                :data-hint="albumClip.title">
                {{ albumClip.title }}
            </p>
            <div
                class="audio-uploader artist-chips"
                :data-hint="artistNames">
                <NameChip
                    v-for="artist in artists"
                    :key="artist.name"
                    :label="artist.name"
                    :to="artistLink(artist)"
                    icon="mdi-account-music" />
            </div>
        </div>
    </div>    
</template>
<script>
import { BASE } from '../../../utilization/path';
import { albumArtists, albumArtistNames } from './albumArtistNames.js';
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
     * アルバムに収録された曲のアーティストです。1 人ずつチップにします。
     * @returns {Array<{id:string,name:string}>}
     */
    artists() {
      return albumArtists(this.albumClip);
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
    /** アーティストの画面へのリンク先。ID が無いアーティストはリンクにしません。 */
    artistLink(artist) {
      return artist.id ? { name: 'artist', query: { ArtistHash: artist.id } } : null;
    },
    createImageSrc(albumKey) {
      return `${BASE.HOME}img/album_art.php?media_hash=`+albumKey;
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
.artist-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}
@media (max-width: 600px) {
  .album {
    width: 99px;
  }
}
</style>

