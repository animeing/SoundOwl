<template>
  <section v-if="visible" ref="bpmSection" class="bpm-gap d-flex flex-column ga-3 border rounded-lg" aria-labelledby="bpm-gap-heading">
    <h3 id="bpm-gap-heading" class="text-subtitle-1 font-weight-medium ma-0">{{ headingText }}</h3>
    <p class="text-body-2 ma-0">These sounds were measured, but no tempo was found, so their BPM is 0. Sounds measured before the tempo detection fix can have a tempo: re-measure them to measure again with the current method. Re-measuring does not change the volume.</p>
    <v-btn v-if="!loading && !loadError && total > 0 && !activeSearch" size="small" variant="tonal" class="align-self-start" :loading="remeasuring === 'all'" :disabled="remeasuring !== null" @click="remeasure(null)">Re-measure all {{ total }}</v-btn>
    <p v-if="resultMessage" role="status" class="text-body-2 bpm-message border rounded-lg ma-0">{{ resultMessage }}</p>
    <p v-if="remeasureError" role="alert" class="text-error bpm-message border rounded-lg ma-0">{{ remeasureError }}</p>
    <form v-if="total > pageSize || activeSearch" class="d-flex flex-wrap align-center ga-2" role="search" @submit.prevent="applySearch">
      <v-text-field v-model="searchInput" label="Search title or file path" density="compact" variant="outlined" hide-details maxlength="200" autocomplete="off" class="flex-grow-1" max-width="440" />
      <v-btn type="submit" variant="tonal">Search all</v-btn>
      <v-btn v-if="searchInput || activeSearch" variant="outlined" @click="clearSearch">Clear search</v-btn>
    </form>
    <p v-if="loading" role="status" class="text-body-2 bpm-message border rounded-lg ma-0">Loading sounds…</p>
    <p v-else-if="loadError" role="alert" class="text-error bpm-message border rounded-lg ma-0">Could not load sounds with BPM 0. Check the backend connection and refresh.</p>
    <p v-else-if="total === 0 && activeSearch" role="status" class="text-body-2 bpm-message border rounded-lg ma-0">No songs match this search. Try another title or path, or clear the search.</p>
    <v-btn v-if="loadError" size="small" variant="tonal" class="align-self-start" @click="refresh">Refresh results</v-btn>
    <p v-if="!loading && !loadError && total > 0" class="text-body-2 ma-0">Showing {{ offset + 1 }}–{{ Math.min(offset + pageSize, total) }} of {{ total }} · newest first</p>
    <v-sheet v-if="!loading && !loadError && total > 0" class="bpm-list overflow-y-auto border rounded" color="transparent" max-height="360" role="region" aria-label="Sounds with BPM 0" tabindex="0">
      <template v-for="(sound, index) in sounds" :key="sound.hash">
        <v-divider v-if="index > 0" />
        <div class="bpm-row d-flex align-center ga-3">
          <div class="d-flex flex-column ga-1 flex-grow-1 text-break">
            <strong>{{ sound.title }}</strong>
            <FilePathDisplay :path="sound.path" />
          </div>
          <v-btn size="small" variant="outlined" class="flex-shrink-0" :aria-label="`Re-measure ${sound.title}`" :loading="remeasuring === sound.hash" :disabled="remeasuring !== null" @click="remeasure(sound.hash)">Re-measure</v-btn>
        </div>
      </template>
    </v-sheet>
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

/**
 * Explain a refused re-measure in words that match its cause.
 * @param {number} status HTTP status of the re-measure response.
 * @param {unknown} detail detail text from the backend, if any.
 * @returns {string} The message to show.
 */
function remeasureErrorMessage(status, detail) {
  const reason = typeof detail === 'string' && detail ? detail : 'Could not re-measure BPM.';
  if (status === 404) return `${reason} The list was refreshed.`;
  if (status === 409) return reason;
  return `${reason} Check the backend connection and try again.`;
}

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
      // A change reported while the list was loading: check again once the load ends, because that load may have read the list before the change.
      pendingQuietRefresh: false,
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
    /**
     * Reload the current page of sounds with BPM 0.
     * @param {{silent?:boolean}} [options] silent keeps the current rows on screen while checking again in the background
     * (used when a measurement finishes, so the list does not flash a loading message).
     */
    async refresh(options = {}) {
      const silent = options?.silent === true;
      const currentRequest = ++this.requestNumber;
      if (!silent) {
        this.loading = true;
        this.loadError = false;
      }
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
          return this.refresh({ silent });
        }
        this.loadError = false;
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
          if (this.pendingQuietRefresh) {
            this.pendingQuietRefresh = false;
            this.refresh({ silent: true });
          }
        }
      }
    },
    /**
     * Check the list again in the background after the number of sounds with BPM 0 changed. While the list is loading,
     * wait for that load to end and then check once more, so a change that came in during the load is not lost.
     */
    refreshQuietly() {
      if (this.loading) {
        this.pendingQuietRefresh = true;
        return;
      }
      return this.refresh({ silent: true });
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
          this.remeasureError = remeasureErrorMessage(response.status, result?.detail);
          return;
        }
        const queuedText = `Queued ${result.queued} ${result.queued === 1 ? 'sound' : 'sounds'} for BPM measurement.`;
        const leftText = result.queued < result.count ? ` ${result.count - result.queued} could not be queued and will be measured by the next Sound Regist.` : '';
        this.resultMessage = `${queuedText}${leftText} Sounds still without a tempo come back to this list after measurement. Sounds that cannot be measured (for example, a file that cannot be read) leave this list and are measured again by the next Sound Regist.`;
      } catch {
        this.remeasureError = 'Could not reach the backend. Check the backend connection and try again.';
      } finally {
        this.remeasuring = null;
        await this.refresh();
      }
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
/* css/style.css の古いリセットが Vuetify のレイヤー外で padding を 0 にし、pa-* などの余白クラスが効かないため、余白だけはここで付ける。 */
.bpm-gap { padding: 16px; }
.bpm-message { padding: 14px 16px; }
.bpm-list { padding: 0 10px; }
.bpm-row { padding-block: 12px; }
</style>
