<template>
    <div class="audio-list">
        <button
            v-for="(item,index) in soundClips"
            :key="index"
            :class="audioItemClass(item)"
            @click.right.prevent="soundContext(item)"
            @click="click(item)">
            <SoundClipComponent :sound-clip="item" />
        </button>
    </div>
</template>
<script>
import audio from '../../audio/AudioPlayer';
import { AudioPlayStateEnum } from '../../audio/enum/AudioPlayStateEnum';
import { AudioClip } from '../../audio/type/AudioClip';
import { BaseFrameWork, ContextMenu, MessageWindow } from '../../base';
import { UpdateSoundInfomationAction } from '../../page';
import { BASE } from '../../utilization/path';
import SoundClipComponent from '../common/SoundClipComponent.vue';

export default {
  name:'PlaylistSoundList',
  components:{
    SoundClipComponent
  },
  
  data() {
    return {soundClips:[], currentPlaySoundClip:audio.currentAudioClip};
  },
  mounted(){
    let action = new class extends BaseFrameWork.Network.RequestServerBase {
      constructor() {
        super(null, BASE.API+'playlist_action', BaseFrameWork.Network.HttpResponseType.JSON, BaseFrameWork.Network.HttpRequestType.POST);
      }
    };
    action.formDataMap.append('method', 'sounds');
    action.formDataMap.append('name', this.$route.query.list);
    action.httpRequestor.addEventListener('success', event=>{
      this.soundClips.splice(0);
      let listNo = 0;
      for (const response of event.detail.response) {
        let audioClip = new AudioClip();
        audioClip.soundHash = response['sound_hash'];
        audioClip.title = response['title'];
        audioClip.artist = response['artist_name'];
        audioClip.album = response['album_title'];
        audioClip.albumKey = response['album_hash'];
        audioClip.artistKey = response['artist_id'];
        audioClip.no = listNo;
        listNo++;
        this.soundClips.push(audioClip);
      }
    });
    action.execute();
  },
  methods:{
    soundContext:(soundClip)=>{
      ContextMenu.contextMenu.destoryChildren();
      {
        let addNextSound = BaseFrameWork.createCustomElement('sw-libutton');
        addNextSound.menuItem.onclick=()=>{
          if(audio.currentAudioClip == undefined) {
            audio.playList.insertAudioClip(soundClip, 0);
            return;
          }
          audio.playList.appendAudioClipNext(soundClip);
        };
        addNextSound.menuItem.value = 'Add to playlist';
        ContextMenu.contextMenu.appendChild(addNextSound);
      }
      {
        let updateSoundData = BaseFrameWork.createCustomElement('sw-libutton');
        updateSoundData.menuItem.onclick=()=>{
          let updateSoundinfoAction = new UpdateSoundInfomationAction;
          updateSoundinfoAction.formDataMap.append('soundhash', soundClip.soundHash);
          updateSoundinfoAction.httpRequestor.addEventListener('success', ()=>{
            let messageWindow = new MessageWindow;
            messageWindow.value = `Updated sound infomation ${soundClip.artist} - ${soundClip.title}`;
            messageWindow.open();
            messageWindow.close(1000);
          });
          updateSoundinfoAction.execute();
        };
        updateSoundData.menuItem.value = 'Information update';
        ContextMenu.contextMenu.appendChild(updateSoundData);
      }
            
    },
    click(soundClip){
      if(ContextMenu.isVisible){
        return;
      }
      let audioBeforeClip = audio.currentAudioClip;
      // 中身が同じでも、検索の結果から続きを足している再生の順番（owner あり）なら、この一覧に置き換えて持ち主を外す（#477）。
      if(!audio.playList.isSamePlaylist(this.soundClips) || audio.playList.owner !== null) {
        audio.playList.updatePlaylist(this.soundClips);
      }
      if(audioBeforeClip == null) {
        audio.play(soundClip);
        return;
      }
      if(audioBeforeClip.equals(soundClip)){
        if(audio.currentPlayState === AudioPlayStateEnum.PAUSE || audio.currentPlayState === AudioPlayStateEnum.STOP ){
          audio.play();
        } else {
          if(audio.currentPlayState === AudioPlayStateEnum.PLAY || audio.currentPlayState !== AudioPlayStateEnum.STOP ){
            audio.pause();
          }
        }
        return;
      } else {
        audio.play(soundClip);
      }
    },
    audioItemClass(soundClip) {
      if(this.currentPlaySoundClip == null){
        return 'audio-item';
      }
      return 'audio-item'+(this.currentPlaySoundClip.equals(soundClip)?' audio-list-nowplaying':'');
    }
  }
};
</script>