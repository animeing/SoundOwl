<template>
  <div class="exclusion-path-list" role="group" aria-label="Exclusion Paths">
    <div class="exclusion-path-heading">
      <span class="exclusion-path-title">Exclusion Paths</span>
      <v-chip size="small" label>RegExp</v-chip>
    </div>
    <p class="text-caption">Each entry is a regular expression. Folders whose path matches an entry are not scanned.</p>
    <v-text-field
      v-model="query"
      class="exclusion-path-search"
      placeholder="Search..."
      aria-label="Search exclusion paths"
      prepend-inner-icon="mdi-magnify"
      variant="filled"
      density="compact"
      hide-details
      clearable
    />
    <!-- 件数が増えてもカードを伸ばさず、この中だけをスクロールする。 -->
    <div ref="scroller" class="exclusion-path-scroll">
      <ExclusionPathField
        v-for="{ entry, position } in visibleEntries"
        :key="entry.id"
        :pattern="entry.pattern"
        :position="position"
        :disabled="disabled"
        @update:pattern="updatePattern(entry.id, $event)"
        @remove="removeEntry(entry.id)"
      />
      <p v-if="modelValue.length === 0" class="text-caption exclusion-path-empty">No exclusion paths. Every folder is scanned.</p>
      <p v-else-if="visibleEntries.length === 0" class="text-caption exclusion-path-empty">No exclusion paths match the search.</p>
    </div>
    <v-btn
      color="fixed-dark-surface"
      style="color: rgb(var(--v-theme-on-fixed-dark-surface));"
      class="pa-2 text-uppercase exclusion-path-add"
      prepend-icon="mdi-plus"
      :disabled="disabled"
      @click="addEntry"
    >add exclusion path</v-btn>
  </div>
</template>

<script>
import ExclusionPathField from './ExclusionPathField.vue';
import { createExclusionEntry, filterExclusionEntries } from '../../../utilization/exclusionPaths.js';

/** 除外パスを1件1ブロックで並べ、検索・追加・削除する。v-model は {id, pattern} の配列。 */
export default {
  name: 'ExclusionPathList',
  components: { ExclusionPathField },
  props: {
    modelValue: { type: Array, required: true },
    disabled: { type: Boolean, default: false }
  },
  emits: ['update:modelValue'],
  data() {
    // keptIds: 検索中に編集したブロック。入力の途中で検索語を含まなくなっても欄が消えないよう、検索語を変えるまで残す。
    return { query: '', keptIds: [] };
  },
  computed: {
    visibleEntries() {
      return filterExclusionEntries(this.modelValue, this.query, this.keptIds);
    }
  },
  watch: {
    query() {
      this.keptIds = [];
    }
  },
  methods: {
    updatePattern(id, pattern) {
      if (!this.keptIds.includes(id)) {
        this.keptIds = [...this.keptIds, id];
      }
      this.$emit('update:modelValue', this.modelValue.map((entry) => (entry.id === id ? { ...entry, pattern } : entry)));
    },
    removeEntry(id) {
      this.$emit('update:modelValue', this.modelValue.filter((entry) => entry.id !== id));
    },
    /** 検索を解除して空のブロックを末尾に足し、その欄へ移る（一覧は欄が見える位置までスクロールする）。 */
    addEntry() {
      this.query = '';
      this.$emit('update:modelValue', [...this.modelValue, createExclusionEntry()]);
      this.$nextTick(() => {
        const inputs = this.$refs.scroller.querySelectorAll('.exclusion-path-input input');
        inputs[inputs.length - 1]?.focus();
      });
    }
  }
};
</script>

<style scoped>
/* Sound カードの残りの高さを使い、件数では伸びない（横に並ぶ DB・WebSocket カードと同じ高さを保つ）。 */
.exclusion-path-list {
  flex: 1 1 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding-top: 8px;
}

.exclusion-path-heading {
  display: flex;
  align-items: center;
  gap: 8px;
}

.exclusion-path-title {
  font-size: 1rem;
  line-height: 1.5;
}

/* 一覧のすぐ上に、他の設定欄と同じ filled の見た目で置く。 */
.exclusion-path-search {
  flex: 0 0 auto;
  margin-bottom: 8px;
}

.exclusion-path-list > .text-caption {
  margin: 4px 0 8px;
}

/* 高さの元にならないよう flex-basis を 0 にし、最低でもブロック2件分（56px の欄と 22px の説明行）を見せる。 */
.exclusion-path-scroll {
  flex: 1 1 0;
  min-height: 156px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: thin;
}

.exclusion-path-add {
  align-self: flex-start;
  margin-top: 8px;
}
</style>
