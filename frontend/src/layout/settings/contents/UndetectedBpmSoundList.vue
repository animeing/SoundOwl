<template>
  <section v-if="visible" ref="bpmSection" class="bpm-gap d-flex flex-column ga-3" aria-labelledby="bpm-gap-heading">
    <h3 id="bpm-gap-heading" class="text-subtitle-1 font-weight-medium ma-0">{{ headingText }}</h3>
    <p class="text-body-2 bpm-help ma-0">These sounds were measured, but no tempo was found, so their BPM is 0. Sounds measured before the tempo detection fix can have a tempo: re-measure them to measure again with the current method. Re-measuring does not change the volume.</p>
    <div v-if="!loading && !loadError && total > 0 && !activeSearch" class="d-flex flex-wrap align-center ga-2">
      <v-btn size="small" color="fixed-dark-surface" class="bpm-remeasure-all" :loading="remeasuring === 'all'" :disabled="remeasuring !== null" @click="remeasure(null)">Re-measure all {{ total }}</v-btn>
    </div>
    <p v-if="resultMessage" role="status" class="text-body-2 bpm-message ma-0">{{ resultMessage }}</p>
    <p v-if="remeasureError" role="alert" class="text-error bpm-message ma-0">{{ remeasureError }}</p>
    <form v-if="total > pageSize || activeSearch" class="d-flex flex-wrap align-end ga-2" role="search" @submit.prevent="applySearch">
      <label class="bpm-search-input d-flex flex-column ga-1">
        <span>Search title or file path</span>
        <input v-model="searchInput" type="text" maxlength="200" autocomplete="off" />
      </label>
      <v-btn type="submit" color="fixed-dark-surface" class="bpm-search-button">Search all</v-btn>
      <v-btn v-if="searchInput || activeSearch" variant="outlined" @click="clearSearch">Clear search</v-btn>
    </form>
    <p v-if="loading" role="status" class="bpm-message text-body-2 ma-0">Loading sounds…</p>
    <p v-else-if="loadError" role="alert" class="bpm-message text-error ma-0">Could not load sounds with BPM 0. Check the backend connection and refresh.</p>
    <p v-else-if="total === 0" role="status" class="bpm-message text-body-2 ma-0">No songs match this search. Try another title or path, or clear the search.</p>
    <v-btn v-if="loadError" size="small" variant="tonal" class="align-self-start" @click="refresh">Refresh results</v-btn>
    <p v-if="!loading && !loadError && total > 0" class="text-body-2 ma-0">Showing {{ offset + 1 }}–{{ Math.min(offset + pageSize, total) }} of {{ total }} · newest first</p>
    <div v-if="!loading && !loadError && total > 0" class="bpm-list" role="region" aria-label="Sounds with BPM 0" tabindex="0">
      <div v-for="sound in sounds" :key="sound.hash" class="bpm-row d-flex align-center ga-3">
        <div class="d-flex flex-column ga-1 bpm-row-details">
          <strong>{{ sound.title }}</strong>
          <FilePathDisplay :path="sound.path" />
        </div>
        <v-btn size="small" variant="outlined" class="flex-shrink-0" :aria-label="`Re-measure ${sound.title}`" :loading="remeasuring === sound.hash" :disabled="remeasuring !== null" @click="remeasure(sound.hash)">Re-measure</v-btn>
      </div>
    </div>
    <div v-if="!loadError && total > pageSize" class="d-flex align-center justify-space-between ga-2 flex-wrap">
      <v-btn size="small" variant="outlined" aria-label="Previous page" :disabled="offset === 0 || loading" @click="changePage(-1)">Previous</v-btn>
      <span>Page {{ Math.floor(offset / pageSize) + 1 }} / {{ Math.ceil(total / pageSize) }}</span>
      <v-btn size="small" variant="outlined" aria-label="Next page" :disabled="offset + pageSize >= total || loading" @click="changePage(1)">Next</v-btn>
    </div>
  </section>
</template>

<script>
import { BASE } from '../../../utilization/path';
import FilePathDisplay from './FilePathDisplay.vue';

export default {
  name: 'UndetectedBpmSoundList',
  components: { FilePathDisplay },
  data() {
    return {
      pageSize: 10,
      offset: 0,
      searchInput: '',
      activeSearch: '',
      total: 0,
      sounds: [],
      loaded: false,
      loading: false,
      loadError: false,
      requestNumber: 0,
      remeasuring: null,
      resultMessage: '',
      remeasureError: ''
    };
  },
  computed: {
    /** Show the section only when it has something to say: sounds with BPM 0, a search, a load error, or a re-measure result. */
    visible() {
      if (!this.loaded) return false;
      return this.total > 0 || this.activeSearch !== '' || this.loadError || this.resultMessage !== '' || this.remeasureError !== '';
    },
    headingText() {
      if (this.loading || this.loadError) return 'Sounds with BPM 0';
      const matchingLabel = this.activeSearch ? ` ${this.total === 1 ? 'match' : 'matches'}` : '';
      return `Sounds with BPM 0 (${this.total}${matchingLabel})`;
    }
  },
  mounted() { this.refresh(); },
  beforeUnmount() { this.requestNumber += 1; },
  methods: {
    /** Reload the current page of sounds with BPM 0. */
    async refresh() {
      const currentRequest = ++this.requestNumber;
      this.loading = true;
      this.loadError = false;
      try {
        const parameters = new URLSearchParams({ limit: String(this.pageSize), offset: String(this.offset) });
        if (this.activeSearch) parameters.set('search', this.activeSearch);
        const response = await fetch(`${BASE.API}undetected_bpm_sounds?${parameters}`);
        if (!response.ok) throw new Error('BPM list request failed.');
        const result = await response.json();
        if (!result || !Number.isSafeInteger(result.total) || result.total < 0 || !Array.isArray(result.sounds)) {
          throw new Error('Invalid BPM list response.');
        }
        if (currentRequest !== this.requestNumber) return;
        if (result.total > 0 && this.offset >= result.total) {
          this.offset = Math.floor((result.total - 1) / this.pageSize) * this.pageSize;
          return this.refresh();
        }
        this.total = result.total;
        this.sounds = result.sounds;
      } catch {
        if (currentRequest !== this.requestNumber) return;
        this.total = 0;
        this.sounds = [];
        this.loadError = true;
      } finally {
        if (currentRequest === this.requestNumber) {
          this.loading = false;
          this.loaded = true;
        }
      }
    },
    /** Set one sound (or every sound when hash is null) back to unmeasured and queue a BPM-only measurement. */
    async remeasure(hash) {
      this.remeasuring = hash ?? 'all';
      this.resultMessage = '';
      this.remeasureError = '';
      try {
        const body = new URLSearchParams(hash ? { hash } : { all: '1' });
        const response = await fetch(`${BASE.API}bpm_remeasure`, { method: 'POST', body });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result || !Number.isSafeInteger(result.count) || !Number.isSafeInteger(result.queued)) {
          throw new Error(typeof result?.detail === 'string' ? result.detail : 'Could not re-measure BPM.');
        }
        const queuedText = `Queued ${result.queued} ${result.queued === 1 ? 'sound' : 'sounds'} for BPM measurement.`;
        const leftText = result.queued < result.count ? ` ${result.count - result.queued} could not be queued and will be measured by the next Sound Regist.` : '';
        this.resultMessage = `${queuedText}${leftText} Sounds still without a tempo come back to this list after measurement.`;
      } catch (error) {
        this.remeasureError = `${error.message} Check the backend connection and try again.`;
      } finally {
        this.remeasuring = null;
      }
      await this.refresh();
    },
    /** Search all sounds with BPM 0 and restart from the first page. */
    applySearch() {
      this.activeSearch = String(this.searchInput ?? '').trim();
      this.offset = 0;
      this.refresh();
    },
    /** Remove the search and show the first page again. */
    clearSearch() {
      this.searchInput = '';
      this.activeSearch = '';
      this.offset = 0;
      this.refresh();
    },
    /** Move by one page and show its first row. */
    async changePage(direction) {
      const nextOffset = this.offset + direction * this.pageSize;
      if (nextOffset < 0 || nextOffset >= this.total) return;
      this.offset = nextOffset;
      await this.refresh();
      this.$refs.bpmSection?.scrollIntoView({ block: 'start' });
    }
  }
};
</script>

<style scoped>
/* css/style.css の古いリセットが Vuetify のレイヤー外で padding を 0 にするため、枠の内側の余白はここで付ける。 */
.bpm-gap { min-width: 0; padding: 16px; border: 1px solid rgba(var(--v-theme-on-surface), 0.2); border-radius: 8px; }
.bpm-help { max-width: 85ch; line-height: 1.5; }
.bpm-message { padding: 14px 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.bpm-search-input { flex: 1 1 280px; width: 100%; max-width: 440px; min-width: 0; }
.bpm-search-input input { width: 100%; padding: 8px 12px; color: inherit; background: transparent; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; font: inherit; }
.bpm-search-input input:focus-visible { outline: 2px solid rgba(var(--v-theme-on-surface), 0.85); outline-offset: 2px; }
.bpm-search-button, .bpm-remeasure-all { color: rgb(var(--v-theme-on-fixed-dark-surface)); }
.bpm-list { max-height: clamp(180px, 34vh, 360px); overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; scrollbar-width: thin; border: 1px solid rgba(var(--v-theme-on-surface), 0.16); border-radius: 6px; padding: 0 10px; }
.bpm-list:focus-visible { outline: 2px solid rgba(var(--v-theme-on-surface), 0.85); outline-offset: 2px; }
.bpm-row { padding-block: 12px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.bpm-row:first-child { border-top: 0; }
.bpm-row-details { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
</style>
