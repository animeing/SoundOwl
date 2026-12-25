<template>
  <v-container class="equalizer-container" fluid>
    <v-card class="equalizer-card" style="background: inherit;">
      <v-card-title>Equalizer</v-card-title>
        <v-card-actions>
          <v-select
            v-model="selectPreset"
            :items="presetNames"
            @update:modelValue="changedPreset"
            label="Preset"
            outlined
            dense
            hide-details
            class="equalizer-preset-select"></v-select>
        </v-card-actions>
        <v-card-text>
          <v-card class="equalizer-setting-card" outlined style="background: inherit;">
            <v-card-title>Setting</v-card-title>
            <v-card-text>
                <div class="equalizer-setting-container">
                  <p
                    v-for="(item, index) in hzArray"
                    :key="index"
                    class="equalizer-setting-item">
                    <span>{{ toViewName(item.hz) }}</span>
                    <sw-h-progress
                      class="setting-equalizer"
                      max="15"
                      min="-15"
                      :slider-value="item.gain"
                      @valueSet="valueChange($event, item)" />
                  </p>
                </div>
              </v-card-text>
            </v-card>
          </v-card-text>
        </v-card>
    </v-container>
</template>
<script>
import audio from '../../../audio/AudioPlayer';
import { BaseFrameWork } from '../../../base';
import { BASE } from '../../../utilization/path';
import { audioParamSave } from '../../../utilization/register';
import {
  EQUALIZER_PRESET_STORAGE_KEY,
  MANUAL_PRESET_NAME,
  gainsForSelection,
  isGainEdited,
  parsePresetState,
  presetNamesWithManual,
  serializePresetState,
} from '../../../audio/effect/equalizer/equalizerPreset';


export default {
  name:'SettingEqualizerComponent',
  data(){
    return {
      hzArray:[],
      presets:{},
      presetNames:[],
      manualGains:[],
      selectPreset:MANUAL_PRESET_NAME
    };
  },
  mounted() {
    this.hzArray = JSON.parse(JSON.stringify(audio.equalizer.leftEqualizer.gains));
    const storage = new BaseFrameWork.Storage.Application.LocalStorageMap();
    const presetState = parsePresetState(storage.get(EQUALIZER_PRESET_STORAGE_KEY), this.hzArray);
    this.manualGains = presetState.manual;
    this.selectPreset = presetState.selected;
    let equalizerPreset = new class extends BaseFrameWork.Network.RequestServerBase{
      constructor(){
        super(
          null,
          `${BASE.API}/sound_equalizer_preset.json`,
          BaseFrameWork.Network.HttpResponseType.JSON,
          BaseFrameWork.Network.HttpRequestType.GET);
      }
    };
    equalizerPreset.httpRequestor.addEventListener('success',e=>{
      this.presets = e.detail.response || {};
      this.presetNames = presetNamesWithManual(this.presets);
      if (!this.presetNames.includes(this.selectPreset)) {
        // 保存していたプリセットがなくなった場合は、今の音を変えずに Manual として扱う。
        this.manualGains = JSON.parse(JSON.stringify(this.hzArray));
        this.selectPreset = MANUAL_PRESET_NAME;
        this.presetStateSave();
      }
    });
    equalizerPreset.execute();
  },
  methods:{
    /**
     * スライダーを動かした帯域を音へ反映し、その時点の設定を Manual として保存します。
     * プリセットを選んだ状態で動かした場合も Manual に切り替わり、プリセットの値は変わりません。
     * 表示時やプリセット選択でスライダーへ値を入れた時の通知は値が変わらないため無視します。
     */
    valueChange(event, value){
      if (!isGainEdited(value.gain, event.target.sliderValue)) {
        return;
      }
      value.gain = (event.target.sliderValue);
      audio.equalizer.applyHzGain({left:{hz:value.hz,gain:value.gain},right:{hz:value.hz,gain:value.gain}});
      this.selectPreset = MANUAL_PRESET_NAME;
      this.manualGains = JSON.parse(JSON.stringify(this.hzArray));
      audioParamSave();
      this.presetStateSave();
    },
    /**
     * 選んだプリセット（Manual は保持している Manual の値）を画面と音の両方へ反映し、保存します。
     */
    changedPreset(){
      const gains = gainsForSelection(this.selectPreset, this.presets, this.manualGains, this.hzArray);
      if (gains === null) {
        this.selectPreset = MANUAL_PRESET_NAME;
        return;
      }
      this.hzArray = gains;
      this.gainsUpdate();
      this.presetStateSave();
    },
    gainsUpdate(){
      const gains = JSON.parse(JSON.stringify(this.hzArray));
      audio.equalizer.applyEffect({left:gains, right:JSON.parse(JSON.stringify(gains))});
      audioParamSave();
    },
    presetStateSave(){
      const storage = new BaseFrameWork.Storage.Application.LocalStorageMap();
      storage.set(EQUALIZER_PRESET_STORAGE_KEY, serializePresetState(this.selectPreset, this.manualGains));
    },
    toViewName(val) {
      let hzInt = ~~val;
      let isKiloParam = (hzInt%1000) == 0;
      let kiloParam = hzInt/1000;
      if(isKiloParam){
        return `${kiloParam}kHz`;
      }
      return `${hzInt}Hz`;
    },
  }
};
</script>
<style>
/* The legacy element reset overrides Vuetify's layered card spacing. */
.equalizer-container {
  padding: 16px;
}

.equalizer-card > .v-card-title,
.equalizer-setting-card > .v-card-title {
  padding: 8px 16px;
  font-size: 20px;
  line-height: 32px;
}

.equalizer-card > .v-card-actions {
  padding: 0 8px 8px;
}

.equalizer-preset-select .v-field {
  padding: 0 12px 0 0;
}

.equalizer-preset-select .v-field__input {
  padding: 24px 6px 4px 16px;
}

.equalizer-preset-select .v-field-label {
  margin: 0 6px 0 16px;
}

.equalizer-preset-select .v-field__append-inner {
  width: 28px;
}

.equalizer-card > .v-card-text {
  padding: 16px;
}

.equalizer-setting-card {
  margin-bottom: 16px;
}

.equalizer-setting-card > .v-card-text {
  padding: 0 16px 16px;
}

.equalizer-card .equalizer-setting-container {
  line-height: 1.425;
}
</style>
