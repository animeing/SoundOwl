<template>
  <v-tooltip location="bottom">
    <template #activator="{ props: tooltipProps }">
      <v-chip
        v-bind="tooltipProps"
        class="name-chip"
        :size="size"
        :prepend-icon="icon"
        :to="to || undefined"
        :link="Boolean(to)"
        variant="tonal"
        @click="stopWhenLinked"
      >
        <span class="text-truncate">{{ label }}</span>
      </v-chip>
    </template>
    <span>{{ label }}</span>
  </v-tooltip>
</template>

<script>
/**
 * アーティスト名・アルバム名を 1 件ずつ見せるチップです。
 * 行全体がボタン（再生やアルバムを開く）なので、リンク先があるチップを押したときだけ
 * 行の動作へ伝えずにリンク先へ移ります。リンク先が無いチップは押せる部品にせず
 * （Tab で止まらず）、押すと行の動作になります。
 */
export default {
  name: 'NameChip',
  props: {
    /** チップに出す名前。 */
    label: { type: String, required: true },
    /** 押したときの移動先（vue-router の to）。無ければ押しても移動しません。 */
    to: { type: [Object, String], default: null },
    /** 名前の前に出す mdi のアイコン名。 */
    icon: { type: String, default: undefined },
    /** v-chip の size。 */
    size: { type: String, default: 'small' },
  },
  methods: {
    stopWhenLinked(event) {
      if (this.to) {
        event?.stopPropagation();
      }
    },
  },
};
</script>

<style scoped>
/* 長い名前を省略表示するため、チップの中身が幅に合わせて縮むようにする。 */
.name-chip :deep(.v-chip__content) {
  min-width: 0;
}

/*
 * 古い共通リセット（css/style.css）がレイヤー外で span や i の margin・padding を 0 にし、
 * Vuetify のチップの余白とアイコンの間隔を消すため、Vuetify の値に戻す。
 */
.name-chip,
.name-chip :deep(.v-icon) {
  margin: revert-layer;
  padding: revert-layer;
}
</style>
