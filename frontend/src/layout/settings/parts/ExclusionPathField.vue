<template>
  <div class="exclusion-path-field">
    <v-text-field
      class="exclusion-path-input"
      :label="`Exclusion Path ${position}`"
      :model-value="pattern"
      :name="`exclusionPaths[${position - 1}]`"
      prepend-inner-icon="mdi-regex"
      variant="filled"
      autocomplete="off"
      spellcheck="false"
      :error-messages="errorMessage"
      :disabled="disabled"
      @update:model-value="$emit('update:pattern', $event)"
    />
    <div class="exclusion-path-remove">
      <v-btn
        icon="mdi-close"
        variant="text"
        density="comfortable"
        :aria-label="`Remove exclusion path ${position}`"
        :disabled="disabled"
        @click="$emit('remove')"
      />
    </div>
  </div>
</template>

<script>
import { exclusionPatternError } from '../../../utilization/exclusionPaths.js';

/** 除外パス1件の入力と削除ボタン。値が正規表現として使えないときは欄の下に理由を出す。 */
export default {
  name: 'ExclusionPathField',
  props: {
    pattern: { type: String, default: '' },
    position: { type: Number, required: true },
    disabled: { type: Boolean, default: false }
  },
  emits: ['update:pattern', 'remove'],
  computed: {
    errorMessage() {
      return exclusionPatternError(this.pattern);
    }
  }
};
</script>

<style scoped>
.exclusion-path-field {
  display: flex;
  align-items: flex-start;
  gap: 4px;
}

.exclusion-path-input {
  flex: 1 1 auto;
  min-width: 0;
}

/* 他の設定欄と同じく、入力済みのときはラベルと値が重ならない位置に値を置く。 */
.exclusion-path-input :deep(.v-field--variant-filled.v-field--active .v-field__input) {
  padding-top: 24px;
}

/* 削除ボタンは、入力欄（filled の 56px）の高さの中央にそろえる。 */
.exclusion-path-remove {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  height: 56px;
}
</style>
