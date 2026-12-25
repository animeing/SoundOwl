<template>
  <SettingFormComponent
    ref="formRef"
    :backend-saving="isBackendSaving"
    :settings-locked="isBackendSaving || !isBackendReady"
    @backend-update="backendUpdate"
  />
  <div class="d-flex justify-start mb-6 settings-actions">
    <v-btn
      color="fixed-dark-surface"
      :disabled="isBackendSaving || !isBackendReady || (isAction && !isConnectWebSocket)"
      :data-hint="isConnectWebSocket
        ? undefined
        : 'The operation cannot be performed because the WebSocket connection has not been established.'"
      @click="settingUpdate"
      style="color: rgb(var(--v-theme-on-fixed-dark-surface));"
      class="pa-2 text-uppercase"
    >setting update</v-btn>
    <v-btn
      color="fixed-dark-surface"
      :disabled="isBackendSaving || !isBackendReady || (isAction && !isConnectWebSocket)"
      :loading="isAction"
      style="position: relative; color: rgb(var(--v-theme-on-fixed-dark-surface));"
      :data-hint="isConnectWebSocket
        ? undefined
        : 'The operation cannot be performed because the WebSocket connection has not been established.'"
      @click="soundRegist"
      class="pa-2 text-uppercase"
    >sound regist</v-btn>
  </div>
  <AllowedOriginsCard ref="allowedOriginsRef" />
</template>

<script>
import { MessageButtonWindow, MessageWindow, toBoolean } from '../../../base';
import SettingFormComponent from './SettingFormComponent.vue';
import AllowedOriginsCard from './AllowedOriginsCard.vue';
import { SiteStatus, SoundRegistAction, UpdateSetting } from '../../../page';
import { reconnectWebSocket, SoundOwlProperty } from '../../../websocket';
import { saveBackendServer } from '../../../utilization/path';
import { showInvalidExclusionPaths, showSettingUpdateError, showSoundRegistrationError, showSoundRegistrationResult } from '../registrationFeedback.js';

export default {
  name:'SettingServerComponent',
  components:{
    SettingFormComponent,
    AllowedOriginsCard
  },
  data(){
    return {
      isConnectWebSocket: SoundOwlProperty.WebSocket.status,
      isAction: false,
      isBackendSaving: false,
      isBackendReady: true
    };
  },
  created(){
    SoundOwlProperty.WebSocket.EventTarget.addEventListener('change', this.updateWebConnection);
    SoundOwlProperty.WebSocket.EventTarget.addEventListener('update', this.updateProperties);
  },
  beforeUnmount() {
    SoundOwlProperty.WebSocket.EventTarget.removeEventListener('change', this.updateWebConnection);
    SoundOwlProperty.WebSocket.EventTarget.removeEventListener('update', this.updateProperties);
  },
  methods:{
    async backendUpdate(){
      this.isBackendSaving = true;
      this.isBackendReady = false;
      // 許可一覧のカードは、Backend Server の変更の知らせ（path.js の backendChanges）で止まり、変え終えたら読み直す。
      try {
        try {
          await saveBackendServer(this.$refs.formRef.getBackendServer());
        } catch {
          // 接続先を保存できなかったので、Backend Server は変わっていない（設定の読み込みの失敗とは案内を分ける）。
          showAlert('Could not save Backend Server. Check the URL and that the SoundOwl frontend server is running, then try again.');
          return;
        }
        // 保存を待つ間にタブを移っていたら、この画面の部品はもう無い（戻った画面は自分で読み直す）。
        const form = this.$refs.formRef;
        if (!form) {
          return;
        }
        const settings = await form.reloadBackendSettings();
        form.applyBackendSettings(settings);
        form.refreshRegistrationDetails();
        reconnectWebSocket();
        this.isBackendReady = true;
        const message = new MessageWindow();
        message.value = 'Backend updated.';
        message.open();
        message.close(700);
      } catch {
        showAlert('Could not load the settings from the backend. Check Backend Server and that the backend allows this page.');
      } finally {
        this.isBackendSaving = false;
      }
    },
    async settingUpdate(){
      if (!this.$refs.formRef.hasValidExclusionPaths()) {
        showInvalidExclusionPaths();
        return;
      }
      const formData = this.$refs.formRef.getFormData();
      const updateSetting = new UpdateSetting();
      for(const [key, value] of Object.entries(formData)) {
        if (Array.isArray(value)) {
          value.forEach((item) => updateSetting.formDataMap.append(`${key}[]`, item));
        } else {
          updateSetting.formDataMap.set(key, value);
        }
      }
      updateSetting.httpRequestor.addEventListener('success', () => {
        const message = new MessageWindow();
        message.value = 'Updated.';
        message.open();
        message.close(500);
      });
      // DB に接続できない値や正規表現として使えない除外パスはバックエンドが保存しないので、理由を出して入力を直してもらう。
      updateSetting.httpRequestor.addEventListener('error', event => showSettingUpdateError(event.detail?.response));
      updateSetting.execute();
    },
    updateWebConnection() {
      this.isConnectWebSocket = SoundOwlProperty.WebSocket.status;
    },
    updateProperties() {
      this.isAction = SoundOwlProperty.SoundRegist.registStatus;
      if(this.isAction) {
        this.isConnectWebSocket = false;
      } else if (SoundOwlProperty.WebSocket.status) {
        this.isConnectWebSocket = true;
      }
    },
    async soundRegist() {
      await new Promise((resolve, reject)=>{
        let siteStatus = new SiteStatus;
        siteStatus.httpRequestor.addEventListener('success', event=>{
          let data = event.detail.response;
          if(toBoolean(data['regist_status'])) {
            reject(new Error('Sound registration is already running.'));
            return;
          } else {
            resolve();
          }
        });
        siteStatus.httpRequestor.addEventListener('error', () => reject(new Error('Could not check registration status.')));
        siteStatus.execute();
      }).then(()=>{
        const registrationProgress = new MessageButtonWindow();
        registrationProgress.value = 'Sound Registing.';
        registrationProgress.addItem('Close', () => registrationProgress.close());
        registrationProgress.open();
        const soundRegistAction = new SoundRegistAction();
        soundRegistAction.httpRequestor.addEventListener('success', event => {
          registrationProgress.close();
          showSoundRegistrationResult(event.detail?.response);
          this.$refs.formRef.refreshRegistrationDetails();
        });
        soundRegistAction.httpRequestor.addEventListener('error', event => {
          registrationProgress.close();
          showSoundRegistrationError(event.detail?.response);
          this.$refs.formRef.refreshRegistrationDetails();
        });
        soundRegistAction.execute();
      }).catch(error => showSoundRegistrationError({ detail: error.message }));
    }
  }
}


/**
 * 閉じるまで残る通知を出す。
 * @param {string} text 通知の文。
 */
function showAlert(text) {
  const message = new MessageButtonWindow();
  message.setAttribute('role', 'alert');
  message.value = text;
  message.addItem('Close', () => message.close());
  message.open();
}
</script>

<style scoped>
.settings-actions {
  width: 100%;
  padding-inline: 16px;
  gap: 8px;
}

@media (max-width: 600px) {
  .settings-actions { flex-direction: column; }
  .settings-actions :deep(.v-btn) { width: 100%; }
}
</style>

