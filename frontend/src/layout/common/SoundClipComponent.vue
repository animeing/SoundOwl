<template>
  
  <ContextMenu
    :items="menuData"
    @select="item => item.action()"
    style="display:block;"
  >
    <v-card
      color="grey-darken-3"
    >
      <v-row :class="['sound-clip-container', { 'small-height': isSmallHeight }]" align="center" justify="start" no-gutters>
        <v-col cols="auto" class="album">
          <v-img
            :src="createImageSrc(soundClip.albumKey)"
            :aspect-ratio="1"
            :width="albumWidth"
            :height="albumHeight"
            class="album-image"
            lazy-src="img/placeholder-image.webp"
          >
            <template #placeholder>
              <v-skeleton-loader type="image" class="fill-height"></v-skeleton-loader>
            </template>
          </v-img>
        </v-col>

        <v-col class="layout-box">
          <v-tooltip bottom>
            <template #activator="{ props }">
              <div
                v-bind="props"
                class="audio-title"
                :title="soundClip.title"
              >
                {{ soundClip.title }}
              </div>
            </template>
            <span>{{ soundClip.title }}</span>
          </v-tooltip>

          <div v-if="nameChips" class="name-chips">
            <NameChip
              v-if="soundClip.artist"
              :label="soundClip.artist"
              :to="{ name: 'artist', query: { ArtistHash: soundClip.artistKey } }"
              :size="chipSize"
              icon="mdi-account-music"
            />
            <NameChip
              v-if="hasAlbumData"
              :label="soundClip.album"
              :to="{ name: 'album', query: { AlbumHash: soundClip.albumKey } }"
              :size="chipSize"
              icon="mdi-album"
            />
          </div>
          <template v-else>
            <v-tooltip bottom>
              <template #activator="{ props }">
                <router-link
                  v-bind="props"
                  :to="{ name: 'artist', query: { ArtistHash: soundClip.artistKey } }"
                  class="audio-information"
                  @click.stop
                >
                  {{ soundClip.artist }}
                </router-link>
              </template>
              <span>{{ soundClip.artist }}</span>
            </v-tooltip>

            <v-tooltip bottom v-if="hasAlbumData">
              <template #activator="{ props }">
                <router-link
                  v-bind="props"
                  :to="{ name: 'album', query: { AlbumHash: soundClip.albumKey } }"
                  class="audio-information audio-description"
                  @click.stop
                >
                  {{ soundClip.album }}
                </router-link>
              </template>
              <span>{{ soundClip.album }}</span>
            </v-tooltip>
          </template>
        </v-col>
      </v-row>
    </v-card>
  </ContextMenu>
</template>


<script>
import { defineComponent, computed } from 'vue';
import { AudioClip } from '../../audio/type/AudioClip';
import { BASE } from '../../utilization/path';
import audio from '../../audio/AudioPlayer';
import ContextMenu from '../common/ContextMenu.vue';
import NameChip from './NameChip.vue';
import { UpdateSoundInfomationAction } from '../../page';
import { MessageWindow } from '../../base';

const isMobile = () =>
  typeof window !== 'undefined' &&
  window.matchMedia('(max-width: 600px)').matches;

export default defineComponent({
  name: 'SoundClipComponent',
  components:{
    ContextMenu,
    NameChip,
  },
  props: {
    soundClip: {
      type: Object,
      required: true,
      default: () => ({}),
    },
    albumHeight: {
      type: Number,
      default: () => (isMobile() ? 85 : 170),
    },
    albumWidth: {
      type: Number,
      default: () => (isMobile() ? 99 : 199),
    },
    /** アーティスト名とアルバム名を、それぞれの画面へのリンクを持つチップで表示する。 */
    nameChips: {
      type: Boolean,
      default: false,
    },
  },
  data() {
    return {
      hasAlbumData: true,
      menuData: [
        {
          label: 'Add to PlayList',
          children: [
            { label: 'Play Next', action: ()=> this.addPlayList(this.soundClip, 0) },
            { label: 'Add to Last', action: () => this.addPlayList(this.soundClip, audio.playList.length) },
          ],
        },
        { label: 'Information update', action: () => this.updateSoundInformation() },
      ],
    };
  },
  computed: {
    isSmallHeight() {
      return this.albumHeight <= 135;
    },
    chipSize() {
      return this.isSmallHeight ? 'x-small' : 'small';
    },
  },
  mounted() {
    this.hasAlbumData =
      this.soundClip.albumKey !== undefined && this.soundClip.albumKey !== '';
  },
  methods: {
    /** 表示中の曲を個別更新し、API が成功したときだけ完了通知を出す。 */
    updateSoundInformation() {
      const updateAction = new UpdateSoundInfomationAction();
      updateAction.formDataMap.append('soundhash', this.soundClip.soundHash);
      updateAction.httpRequestor.addEventListener('success', () => {
        const notification = new MessageWindow();
        notification.value = `Updated sound infomation ${this.soundClip.artist} - ${this.soundClip.title}`;
        notification.open();
        notification.close(1000);
      });
      updateAction.execute();
    },
    createImageSrc(albumKey) {
      return `${BASE.HOME}img/album_art.php?media_hash=${albumKey}`;
    },
    addPlayList(item, point = 0) {
      if (audio.currentAudioClip === undefined && point === 0) {
        audio.playList.insertAudioClip(item, 0);
        return;
      }
      if (point === 0) {
        audio.playList.appendAudioClipNext(item);
        return;
      } else {
        audio.playList.insertAudioClip(item, point);
      }
    },
  },
});
</script>

<style scoped>
.sound-clip-container {
  --sound-clip-gutter: 12px;
  border-bottom: 1px solid var(--subcoloraccentcolor);
  transition: 0.8s;
  background: var(--basecolor);
  height: 100%; 
  margin: calc(-1 * var(--sound-clip-gutter));
  padding: 8px 16px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
}

.sound-clip-container.small-height {
  padding: 4px 8px
}

.album {
  border: 1px solid var(--itemfcbgcolor);
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-bottom: 8px;
  padding: var(--sound-clip-gutter);
}

.album-image {
  border-radius: 8px;
  max-width: 100%;
  max-height: 100%;
}

.layout-box {
  display: flex;
  flex-direction: column;
  justify-content: center;
  align-items: flex-start;
  padding: var(--sound-clip-gutter) var(--sound-clip-gutter) var(--sound-clip-gutter) 16px;
  height: 100%;
  flex: 1;
  gap: 4px;
}

.sound-clip-container.small-height .layout-box {
  padding-left: 0;
  gap: 2px;
}

.audio-title {
  font-size: 1rem;
  font-weight: bold;
  text-wrap: wrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sound-clip-container.small-height .audio-title {
  font-size: 0.9rem;
}

.audio-information {
  font-size: 0.9rem;
  color: var(--text-color);
  text-decoration: none;
  display: inline;
}

.sound-clip-container.small-height .audio-information {
  font-size: 0.8rem;
}

.audio-description {
  font-size: 0.8rem;
  color: var(--subtext-color);
  display: inline;
}

.sound-clip-container.small-height .audio-description {
  font-size: 0.7rem;
}

.audio-title,
.audio-information,
.audio-description {
  margin-bottom: 0;
}

.sound-clip-container.small-height .layout-box {
  gap: 2px; 
}

/* 従来の文字のリンクと同じく、アーティスト名とアルバム名を別の行に並べる。 */
.name-chips {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  max-width: 100%;
}
.sound-clip-container {
  display: flex;
  flex-wrap: wrap;
}
</style>
