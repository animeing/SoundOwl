<template>
  <v-container class="allowed-origins" fluid>
    <v-card class="allowed-origins-card box" style="background: inherit;" role="group" aria-label="Allowed Origins">
      <v-card-title>Allowed Origins</v-card-title>
      <v-card-text>
        <v-divider class="allowed-origins-divider" />
        <p class="text-caption allowed-origins-caption">
          The backend accepts requests from pages at these origins. With * in CORS_ALLOW_ORIGINS, pages on the same host name as the backend are also accepted.
        </p>
        <p class="text-caption allowed-origins-caption allowed-origins-page">This page: {{ pageOrigin }}</p>

        <p v-if="loadFailed" class="text-caption text-error allowed-origins-caption allowed-origins-load-error" role="alert">
          Could not load the allowed origins. If this page and the backend use different host names, add {{ pageOrigin }} to CORS_ALLOW_ORIGINS in .env and restart the backend. If you open the backend by a domain name, add its URL too.
        </p>

        <template v-else>
          <div class="text-subtitle-1 allowed-origins-heading">From CORS_ALLOW_ORIGINS</div>
          <div class="d-flex flex-wrap allowed-origins-environment">
            <v-chip v-for="origin in environment" :key="origin" size="small" label>
              {{ origin === '*' ? '* (same host name)' : origin }}
            </v-chip>
            <span v-if="environment.length === 0" class="text-caption">None</span>
          </div>

          <div class="text-subtitle-1 allowed-origins-heading">Added here</div>
          <p class="text-caption allowed-origins-note">Saved by the backend in allowed-origins.json and kept after a restart.</p>
          <div
            v-for="entry in entries"
            :key="entry.id"
            class="d-flex align-start allowed-origins-entry"
          >
            <v-text-field
              v-model="entry.origin"
              class="allowed-origin-input flex-grow-1"
              label="Origin"
              placeholder="http://soundowl.lan"
              variant="filled"
              :disabled="locked"
              :error-messages="entryError(entry)"
              @update:model-value="clearRejected(entry)"
            />
            <v-btn
              icon="mdi-delete"
              variant="text"
              class="allowed-origin-remove"
              :aria-label="`Remove ${entry.origin || 'empty origin'}`"
              :disabled="locked"
              @click="removeEntry(entry.id)"
            />
          </div>
          <p v-if="entries.length === 0" class="text-caption allowed-origins-note allowed-origins-empty">No origins added here.</p>

          <div class="d-flex flex-wrap allowed-origins-actions">
            <v-btn
              color="fixed-dark-surface"
              style="color: rgb(var(--v-theme-on-fixed-dark-surface));"
              class="pa-2 text-uppercase"
              prepend-icon="mdi-plus"
              :disabled="locked"
              @click="addEntry"
            >add origin</v-btn>
            <v-btn
              color="fixed-dark-surface"
              style="color: rgb(var(--v-theme-on-fixed-dark-surface));"
              class="pa-2 text-uppercase"
              :loading="saving"
              :disabled="locked"
              @click="requestSave"
            >update allowed origins</v-btn>
          </div>
        </template>
      </v-card-text>
    </v-card>
  </v-container>
</template>

<script>
import { MessageButtonWindow, MessageWindow } from '../../../base';
import { AllowedOriginsAction, UpdateAllowedOriginsAction } from '../../../api/AllowedOriginsAction';
import { BASE, backendChanges, isBackendChanging } from '../../../utilization/path';
import {
  INVALID_ORIGIN_MESSAGE,
  createOriginEntry,
  hasOnlyValidOrigins,
  locksOutPage,
  originInputError,
  toOriginEntries,
  toOriginValues,
} from '../../../utilization/allowedOrigins.js';

/**
 * バックエンドが受け付けるページの送信元（Origin）を表示し、追加分を編集・保存する。
 * 環境変数 CORS_ALLOW_ORIGINS の一覧は表示だけで、ここでは変えない。
 */
export default {
  name: 'AllowedOriginsCard',
  data() {
    return {
      pageOrigin: window.location.origin,
      environment: [],
      // 保存済みの追加分。この画面が締め出されるかの判定に使う。
      saved: [],
      entries: [],
      // バックエンドが不正として返した値。入力を直すまで欄の下に理由を出す。
      rejected: [],
      loading: true,
      loadFailed: false,
      saving: false,
    };
  },
  computed: {
    locked() {
      return this.loading || this.saving;
    },
  },
  created() {
    // 読み込みと保存を始めたときのバックエンドの世代。Backend Server を変えるたびに進め、
    // 前のバックエンドの応答が後から届いても、表示や読み込み中の状態を変えないようにする。
    this.backendGeneration = 0;
    // 締め出しになる保存の確認。Backend Server を変えたら閉じる。
    this.confirmWindow = null;
    // 一覧を読んだバックエンドの API。保存の前に今の接続先と同じかを確かめる。
    this.loadedApi = null;
    // Backend Server の変更は設定画面の別の部品が始めるので、変更の知らせで止めて、終わったら読み直す。
    // タブを移ってこのカードを作り直した後に終わった変更も、ここで知る。
    this.onBackendChangeStart = () => this.beginBackendChange();
    this.onBackendChangeEnd = () => this.load();
    backendChanges.addEventListener('start', this.onBackendChangeStart);
    backendChanges.addEventListener('end', this.onBackendChangeEnd);
  },
  mounted() {
    this.load();
  },
  beforeUnmount() {
    backendChanges.removeEventListener('start', this.onBackendChangeStart);
    backendChanges.removeEventListener('end', this.onBackendChangeEnd);
    // 保存の確認は Vue の外に出すので、タブを移っても残る。閉じて、残った操作も送らないようにする。
    this.backendGeneration += 1;
    this.confirmWindow?.close();
    this.confirmWindow = null;
  },
  methods: {
    /**
     * Backend Server を変え始めたら、変えた先の一覧を読み終えるまで編集と保存を止める。
     * 前のバックエンドの一覧を、変えた先へ保存してしまわないため。
     */
    beginBackendChange() {
      this.backendGeneration += 1;
      this.loading = true;
      // 前のバックエンドの一覧で出した保存の確認は、変えた先へ送らないよう閉じる。
      this.confirmWindow?.close();
      this.confirmWindow = null;
    },
    async load() {
      if (isBackendChanging()) {
        // 変えている途中は読まない（前のバックエンドの一覧を出さない）。変え終えたら end の知らせで読む。
        this.beginBackendChange();
        return;
      }
      const generation = ++this.backendGeneration;
      const api = BASE.API;
      this.loading = true;
      let response;
      let failed = false;
      try {
        response = await new AllowedOriginsAction().execute();
      } catch {
        failed = true;
      }
      if (generation !== this.backendGeneration) {
        // 後から始めた読み込み（変えた先のバックエンド）が表示を決める。
        return;
      }
      if (!failed) {
        this.apply(response.data);
        this.loadedApi = api;
      }
      // 別ホスト名のページは送信元確認で 403 になる。その場合の直し方を出す。
      this.loadFailed = failed;
      this.loading = false;
    },
    /**
     * API の応答で表示を置き換える。保存後もファイルの中身と表示がずれないよう、応答を正とする。
     * @param {{environment?:unknown,saved?:unknown}} data `/api/allowed_origins` などの応答。
     */
    apply(data) {
      this.environment = Array.isArray(data?.environment) ? data.environment : [];
      this.saved = Array.isArray(data?.saved) ? data.saved : [];
      this.entries = toOriginEntries(this.saved);
      this.rejected = [];
    },
    entryError(entry) {
      const value = String(entry.origin ?? '').trim();
      return originInputError(value) || (value && this.rejected.includes(value) ? INVALID_ORIGIN_MESSAGE : '');
    },
    clearRejected(entry) {
      this.rejected = this.rejected.filter((value) => value !== String(entry.origin ?? '').trim());
    },
    addEntry() {
      this.entries = [...this.entries, createOriginEntry()];
      this.$nextTick(() => {
        const inputs = this.$el.querySelectorAll('.allowed-origin-input input');
        inputs[inputs.length - 1]?.focus();
      });
    },
    removeEntry(id) {
      this.entries = this.entries.filter((entry) => entry.id !== id);
    },
    /** 保存すると、このページが受け付けられなくなる場合だけ確認してから保存する。 */
    requestSave() {
      if (!hasOnlyValidOrigins(this.entries)) {
        showMessage('Some origins are not valid. Fix the fields marked in red.');
        return;
      }
      const origins = toOriginValues(this.entries);
      const current = {
        pageOrigin: this.pageOrigin,
        backendUrl: BASE.HOME,
        environment: this.environment,
        saved: this.saved,
      };
      const generation = this.backendGeneration;
      if (!locksOutPage(current, origins)) {
        this.save(origins, false, generation);
        return;
      }
      const confirm = new MessageButtonWindow();
      this.confirmWindow = confirm;
      confirm.setAttribute('role', 'alertdialog');
      confirm.classList.add('allowed-origins-confirm');
      confirm.value = `After saving, ${this.pageOrigin} is no longer allowed, so this page cannot use the backend. Save anyway?`;
      confirm.addItem('Save', () => {
        confirm.close();
        this.confirmWindow = null;
        this.save(origins, true, generation);
      });
      confirm.addItem('Cancel', () => {
        confirm.close();
        this.confirmWindow = null;
      });
      confirm.open();
    },
    /**
     * @param {string[]} origins 保存する追加の送信元。
     * @param {boolean} locksOut 保存でこのページが受け付けられなくなる（確認で Save を選んだ）か。
     * @param {number} generation 保存の一覧を作ったときのバックエンドの世代。今と違えば送らない。
     */
    async save(origins, locksOut, generation) {
      if (generation !== this.backendGeneration) {
        return;
      }
      if (BASE.API !== this.loadedApi) {
        // 一覧を読んだ後に接続先が変わっていたら、送らずに今の接続先から読み直す。
        showMessage('Backend Server changed. The list was loaded again, so check it and save again.');
        this.load();
        return;
      }
      this.saving = true;
      try {
        const response = await new UpdateAllowedOriginsAction().execute(origins);
        if (generation !== this.backendGeneration) {
          // 保存中に Backend Server を変えた。表示は変えた先の一覧のままにする。
          return;
        }
        this.apply(response.data);
        if (locksOut) {
          // 保存の応答までは読めるが、以後この画面からの API 要求は断られる。
          showMessage(`Saved. ${this.pageOrigin} is no longer allowed, so this page cannot use the backend. Add it to CORS_ALLOW_ORIGINS in .env to use it again.`);
          return;
        }
        const message = new MessageWindow();
        message.value = 'Allowed origins updated.';
        message.open();
        message.close(700);
      } catch (error) {
        if (generation !== this.backendGeneration) {
          return;
        }
        const invalid = error?.response?.data?.invalid;
        if (Array.isArray(invalid) && invalid.length > 0) {
          this.rejected = invalid;
          showMessage(`Not saved. These are not valid origins: ${invalid.join(', ')}`);
        } else {
          showMessage('Could not save the allowed origins.');
        }
      } finally {
        this.saving = false;
      }
    },
  },
};

function showMessage(text) {
  const notification = new MessageButtonWindow();
  notification.setAttribute('role', 'alert');
  notification.value = text;
  notification.addItem('Close', () => notification.close());
  notification.open();
}
</script>

<style scoped>
/*
 * 余白は scoped CSS で付ける。css/style.css の古いリセットがレイヤーの外で margin・padding を 0 にするため、
 * Vuetify の余白のクラス（mb-4・ga-2 など）が効かない（除外パスの欄と同じ扱い）。
 */
/* 上の設定フォームのカード（SettingFormComponent の .settings-form）と同じく、本文の左右と下を空ける。 */
.allowed-origins-card :deep(.v-card-text) {
  padding: 0 16px 16px;
}

.allowed-origins-divider {
  margin-bottom: 16px;
}

.allowed-origins-caption {
  margin-bottom: 8px;
}

.allowed-origins-heading {
  margin-top: 8px;
}

.allowed-origins-environment {
  gap: 8px;
  margin: 8px 0 16px;
}

.allowed-origins-note {
  margin-bottom: 8px;
}

.allowed-origins-entry {
  gap: 8px;
}

/* 欄の長い入力で削除ボタンが押し出されないよう、入力欄を縮められるようにする（Vuetify に min-width のクラスが無いため）。 */
.allowed-origin-input {
  min-width: 0;
}

/* 他の設定欄（SettingFormComponent の .settings-field）と同じく、ラベルと入力が重ならないよう入力の上を空ける。 */
.allowed-origin-input :deep(.v-field--variant-filled.v-field--active .v-field__input) {
  padding-top: 24px;
}

/* 削除ボタンを入力欄の高さの中ほどにそろえる。 */
.allowed-origin-remove {
  margin-top: 8px;
}

.allowed-origins-actions {
  gap: 8px;
  margin-top: 8px;
}
</style>
