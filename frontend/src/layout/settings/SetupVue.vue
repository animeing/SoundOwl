<template>
    <div>
        <SettingFormComponent ref="formRef" />
        <div class="setup-actions">
            <input
                type="button"
                class="button"
                value="SetUp"
                @click="setUp">
        </div>
    </div>
</template>
<script>
import { MessageButtonWindow, toBoolean } from '../../base';
import { LockStatus, SetupDataBase, SoundRegistAction, UpdateSetting } from '../../page';
import { reconnectWebSocket } from '../../websocket';
import SettingFormComponent from './contents/SettingFormComponent.vue';
import { showDatabaseSetupError, showInvalidExclusionPaths, showSoundRegistrationError, showSoundRegistrationResult } from './registrationFeedback.js';

export default {
  name:'SetupVue',

  components:{
    SettingFormComponent
  },
  methods:{
        
    async setUp() {
      if (!this.$refs.formRef.hasValidExclusionPaths()) {
        showInvalidExclusionPaths();
        return;
      }
      await new Promise((resolve, reject)=>{
        let lockStatus = new LockStatus();
        lockStatus.sourceAsync = !1;
        lockStatus.httpRequestor.addEventListener('success', event=>{
          let data = event.detail.response;
          if(toBoolean(data['regist_status'])) {
            reject();
            return;
          } else {
            let messageButtonWindow = new MessageButtonWindow();
            messageButtonWindow.value = 'Setup start.';
            messageButtonWindow.addItem('Close', ()=>{
              messageButtonWindow.close();
            });
            messageButtonWindow.open();
            resolve();
          }
        });
        let messageButtonWindow = new MessageButtonWindow();
        messageButtonWindow.value = 'StatusCheck Start.';
        messageButtonWindow.addItem('Close', ()=>{
          messageButtonWindow.close();
        });
        messageButtonWindow.open();
        lockStatus.execute();
      }).then(()=>this.saveSettings()).then(()=>this.createDatabase()).then(()=>{
        // 表が無い間は再接続が上限で止まっていることがあるので、表ができたら接続し直して
        // 登録の進み具合と件数を受け取れるようにする（#584）。
        reconnectWebSocket();
        //即座にデータを入れようとすると失敗するので1秒後に実行する
        setTimeout(()=>{
          const registrationProgress = new MessageButtonWindow();
          registrationProgress.value = 'Sound Registing.';
          registrationProgress.addItem('Close', () => registrationProgress.close());
          registrationProgress.open();
          const soundRegistAction = new SoundRegistAction();
          soundRegistAction.httpRequestor.addEventListener('success', event => {
            registrationProgress.close();
            showSoundRegistrationResult(event.detail?.response);
          });
          soundRegistAction.httpRequestor.addEventListener('error', event => {
            registrationProgress.close();
            showSoundRegistrationError(event.detail?.response);
          });
          soundRegistAction.execute();
        }, 1000);
      }).catch(()=>{});
    },

    /**
     * 入力された設定を保存する。DB 欄の値で接続できない場合はバックエンドが保存しないので、
     * 理由を表示してセットアップを止める（接続できない DB にテーブルを作りに行かない）。
     * @returns {Promise<void>} 保存できたら解決し、できなければ reject する。
     */
    saveSettings() {
      return new Promise((resolve, reject)=>{
        let updateSetting = new UpdateSetting;
        updateSetting.httpRequestor.addEventListener('success', _event=>{
          console.log('setting complate.');
          let messageButtonWindow = new MessageButtonWindow();
          messageButtonWindow.value = 'Setting complete.';
          messageButtonWindow.addItem('Close', ()=>{
            messageButtonWindow.close();
          });
          messageButtonWindow.open();
          resolve();
        });
        updateSetting.httpRequestor.addEventListener('error', event=>{
          let messageButtonWindow = new MessageButtonWindow();
          messageButtonWindow.value = event.detail?.response?.detail || 'Could not save the settings.';
          messageButtonWindow.addItem('Close', ()=>{
            messageButtonWindow.close();
          });
          messageButtonWindow.open();
          reject(new Error('Could not save the settings.'));
        });
        const formData = this.$refs.formRef.getFormData();
        for(const [key, value] of Object.entries(formData)) {
          if (Array.isArray(value)) {
            value.forEach((item) => updateSetting.formDataMap.append(`${key}[]`, item));
          } else {
            updateSetting.formDataMap.set(key, value);
          }
        }
        let messageButtonWindow = new MessageButtonWindow();
        messageButtonWindow.value = 'Setting start.';
        messageButtonWindow.addItem('Close', ()=>{
          messageButtonWindow.close();
        });
        messageButtonWindow.open();
        updateSetting.execute();
      });
    },

    /**
     * DBのテーブルを作成する。登録済みのデータがあるDBは、作り直す前に確認する。
     * 作り直さないを選んだ場合も、既存のDBのまま後続の登録処理へ進む。
     * 作成に失敗した場合は理由を表示し、後続の登録処理へ進まない（#581）。
     * @param {boolean} confirmRebuild 作り直しの確認を受けた要求なら true。
     * @param {string} databaseId 確認したときにバックエンドが示した DB の識別子。確認の後に DB が切り替わっていれば、改めて確認を求められる。
     * @returns {Promise<void>} 作成か、作り直さない選択が済んだら解決し、作成に失敗したら reject する。
     */
    createDatabase(confirmRebuild = false, databaseId = '') {
      return new Promise((resolve, reject)=>{
        const fail = (response) => {
          showDatabaseSetupError(response);
          reject(new Error('Could not create the database tables.'));
        };
        let createTableAction = new SetupDataBase;
        if (confirmRebuild) {
          createTableAction.formDataMap.append('confirm_rebuild', '1');
          createTableAction.formDataMap.append('confirm_database', databaseId);
        }
        createTableAction.httpRequestor.addEventListener('success', event=>{
          // 本文が JSON として読めないと response は null になる（HTTP 200 で HTML を返すプロキシなど）。
          // その場合も作成の失敗として理由を出せるよう、status は null を考慮して読む。
          let data = event.detail.response;
          if(data?.status == 'confirm_required') {
            let confirmWindow = new MessageButtonWindow();
            confirmWindow.value = `The database already contains data.
                        Rebuilding it deletes all registered sounds, playlists, play history and registration failure history.
                        Do you want to rebuild the database?`;
            confirmWindow.addItem('OK', ()=>{
              confirmWindow.close();
              this.createDatabase(true, data.database_id || '').then(resolve, reject);
            });
            confirmWindow.addItem('CANCEL', ()=>{
              confirmWindow.close();
              let messageButtonWindow = new MessageButtonWindow();
              messageButtonWindow.value = 'Kept the existing database.';
              messageButtonWindow.addItem('Close', ()=>{
                messageButtonWindow.close();
              });
              messageButtonWindow.open();
              resolve();
            });
            confirmWindow.open();
            return;
          }
          if(data?.status != 'success') {
            fail(data);
            return;
          }
          let messageButtonWindow = new MessageButtonWindow();
          messageButtonWindow.value = 'Created DB';
          messageButtonWindow.addItem('Close', ()=>{
            messageButtonWindow.close();
          });
          messageButtonWindow.open();
          resolve();
        });
        createTableAction.httpRequestor.addEventListener('error', event=>{
          fail(event.detail?.response);
        });
        let messageButtonWindow = new MessageButtonWindow();
        messageButtonWindow.value = confirmRebuild ? 'DB Rebuild start.' : 'DB Create start.';
        messageButtonWindow.addItem('Close', ()=>{
          messageButtonWindow.close();
        });
        messageButtonWindow.open();
        createTableAction.execute();
      });
    }
  }
};
</script>

<style scoped>
.setup-actions {
  width: 100%;
  padding-inline: 16px;
}
</style>
