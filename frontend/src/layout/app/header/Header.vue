<template>
  <v-app-bar
    app
    :elevation="2"
    color="grey-darken-4"
    dense 
    density="compact">
    <v-toolbar-title >
      <router-link
        :to="{name:'home'}"
        title="Home"
        class="text-h6 text-decoration-none"
        style="color: rgba(var(--v-theme-on-background), var(--v-high-emphasis-opacity));">
        SoundOwl
      </router-link>
    </v-toolbar-title>
    <v-spacer></v-spacer>
    <v-btn
      v-if="isSmall && !showSearch"
      variant="outlined"
      rounded
      height="40"
      @click="toggleSearch"
      class="search-btn"
    >
      <v-icon>mdi-magnify</v-icon>
    </v-btn>

    <v-text-field
      v-if="!isSmall || showSearch"
      v-model="q"
      placeholder="Search..."
      rounded
      hide-details
      clearable
      persistent-clear
      clear-icon="mdi-close-circle"
      @click:clear="clearSearch"
      prepend-inner-icon="mdi-magnify"
      variant="outlined"
      density="compact"
      base-color="rgba(var(--v-theme-on-surface), 0.7)"
      @keydown.enter="submit"
      @blur="handleBlur"
      ref="searchField"
      class="search-input"
      :append-inner-icon="isSmall ? 'mdi-close' : ''"
      @click:append-inner="closeSearch"
    ></v-text-field>
    <div class="menu-slot">
      <Menu></Menu>
    </div>
  </v-app-bar>
</template>
<script>
import Menu from './menu/Menu.vue';
import { ref, watch, nextTick, computed } from 'vue'
import { useDisplay } from 'vuetify'

export default {
  name: 'Header',
  components: {
    Menu
  },
  data() {
    return {
      q: '',
      showSearch: false,
      isSmall:false
    };
  },
  created(){
    const {xs, sm} = useDisplay();
    this.isSmall = computed(() => xs.value || sm.value);
  },
  methods: {
    submit() {
      this.$router.push({ name: 'search', query: { SearchWord: this.q } });
    },
    toggleSearch()  {
      this.showSearch = !this.showSearch;
      if (this.showSearch) {
        nextTick(() => {
          this.$refs.searchField.focus();
        })
      }
    },
    /**
     * 入力した検索語だけを消し、検索欄にフォーカスを戻します。
     * clearable は値を null にするため、submit で "null" を検索しないよう空文字に揃えます。
     * 小さい画面では blur で検索欄が閉じる処理があるため、閉じずに続けて入力できるようにします。
     */
    clearSearch() {
      this.q = '';
      nextTick(() => {
        this.$refs.searchField?.focus();
      });
    },
    closeSearch() {
      if (this.isSmall) {
        this.showSearch = false;
      }
    },
    handleBlur() {
      if (this.isSmall) {
        setTimeout(() => {
          this.showSearch = false;
        }, 100);
      }
    }

  },
}
</script>

<style scoped>
  :deep(.v-toolbar__content) {
    padding-inline: 20px 6px;
  }

  .search-input {
    width: min(40vw, 760px);
    max-width: 760px;
  }

  .search-input :deep(input) {
    font-family: Roboto, sans-serif;
  }

  .search-input :deep(.v-field--prepended) {
    padding-inline-start: 12px;
  }

  .search-input :deep(.v-field--appended) {
    padding-inline-end: 12px;
  }

  .search-input :deep(.v-field__outline) {
    --v-field-border-opacity: 0.7;
  }

  /* The legacy unlayered reset otherwise wins over Vuetify's field borders. */
  .search-input :deep(.v-field__outline__start),
  .search-input :deep(.v-field__outline__end) {
    border: revert-layer;
  }

  .v-toolbar-title{
    overflow-x: hidden;
    margin-inline-start: 0;
    flex: 0 0 auto;
  }
  .search-btn {
    border: 1px solid currentColor;
    flex: 0 0 auto;
  }

  .menu-slot {
    display: flex;
    justify-content: flex-end;
  }

  @media screen and (max-width: 768px) {
    :deep(.v-toolbar__content) {
      padding-inline: 20px 4px;
    }

    .search-input {
      width: 100%;
    }

    .v-spacer {
      display: none;
      visibility: hidden;

    }

    .search-btn {
      margin-left: auto;
    }

    .menu-slot {
      flex: 0 0 auto;
    }
  }
</style>
