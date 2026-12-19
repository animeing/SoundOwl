<template>
  <div class="exclusion-path-list" role="group" aria-label="Exclusion Paths">
    <div class="exclusion-path-heading">
      <span class="exclusion-path-title">Exclusion Paths</span>
      <v-chip size="small" label>RegExp</v-chip>
    </div>
    <p class="text-caption">Each entry is a regular expression. Folders whose path matches an entry are not scanned.</p>
    <ExclusionPathField
      v-for="(entry, index) in modelValue"
      :key="entry.id"
      :pattern="entry.pattern"
      :position="index + 1"
      :disabled="disabled"
      @update:pattern="updatePattern(entry.id, $event)"
      @remove="removeEntry(entry.id)"
    />
    <v-btn
      color="fixed-dark-surface"
      style="color: rgb(var(--v-theme-on-fixed-dark-surface));"
      class="pa-2 text-uppercase"
      prepend-icon="mdi-plus"
      :disabled="disabled"
      @click="addEntry"
    >add exclusion path</v-btn>
  </div>
</template>

<script>
import ExclusionPathField from './ExclusionPathField.vue';
import { createExclusionEntry } from '../../../utilization/exclusionPaths.js';

/** 除外パスを1件1ブロックで並べ、追加・削除する。v-model は {id, pattern} の配列。 */
export default {
  name: 'ExclusionPathList',
  components: { ExclusionPathField },
  props: {
    modelValue: { type: Array, required: true },
    disabled: { type: Boolean, default: false }
  },
  emits: ['update:modelValue'],
  methods: {
    updatePattern(id, pattern) {
      this.$emit('update:modelValue', this.modelValue.map((entry) => (entry.id === id ? { ...entry, pattern } : entry)));
    },
    removeEntry(id) {
      this.$emit('update:modelValue', this.modelValue.filter((entry) => entry.id !== id));
    },
    /** 空のブロックを足し、続けて入力できるようにその欄へ移る。 */
    addEntry() {
      this.$emit('update:modelValue', [...this.modelValue, createExclusionEntry()]);
      this.$nextTick(() => {
        const inputs = this.$el.querySelectorAll('.exclusion-path-input input');
        inputs[inputs.length - 1]?.focus();
      });
    }
  }
};
</script>

<style scoped>
.exclusion-path-list {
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

.exclusion-path-list .text-caption {
  margin-bottom: 8px;
}
</style>
