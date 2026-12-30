
import { BASE } from './utilization/path';

export const SoundOwlProperty = {};
SoundOwlProperty.WebSocket = {};
SoundOwlProperty.WebSocket.EventTarget = new EventTarget();
SoundOwlProperty.WebSocket.status = false;
SoundOwlProperty.WebSocket.retryCount = 7;
SoundOwlProperty.WebSocket.retryInterval = 1000;
/**
 * @type {WebSocket}
 */
SoundOwlProperty.WebSocket.Socket = null;
// 画面からサーバーへは何も送らない。件数やロックの変化はサーバーが通知する（#543 で中継をやめた）。
SoundOwlProperty.SoundRegist = {};
SoundOwlProperty.SoundRegist.registStatus = false;
SoundOwlProperty.SoundRegist.RegistDataCount = {};
SoundOwlProperty.SoundRegist.RegistDataCount.sound = 0;
SoundOwlProperty.SoundRegist.RegistDataCount.artist = 0;
SoundOwlProperty.SoundRegist.RegistDataCount.album = 0;
// 状態はサーバーの値が変わった時だけ届く。設定画面は、次の値が変わった一覧だけを読み直す。
SoundOwlProperty.SoundRegist.RegistDataCount.undetectedBpm = 0;
SoundOwlProperty.SoundRegist.registrationFailures = null;

const maxRetryLimit = 10;
const defaultRetryInterval = 1000;
const minRetryInterval = 100;
const maxRetryInterval = 5000;
let retryCount = 0;
let reconnectTimer = null;
// 上限の警告。状態を受け取れたら（つながったら）閉じる。常に1つだけ出す。
let maxRetryMessage = null;
const closeMaxRetryMessage = () => {
  maxRetryMessage?.close();
  maxRetryMessage = null;
};

export const connectWebSocket = () =>{
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  SoundOwlProperty.WebSocket.Socket = new WebSocket(BASE.WEBSOCKET_URL);

  SoundOwlProperty.WebSocket.Socket.onopen = function() {
    SoundOwlProperty.WebSocket.EventTarget.dispatchEvent(new Event('connect'));
  };

  SoundOwlProperty.WebSocket.Socket.onmessage = function(event) {
    let websocketData = JSON.parse(event.data);
    // 開いただけでは戻さない。DB が使えない間は、開いた直後に 1011 で閉じられる（#584）。
    retryCount = 0;
    closeMaxRetryMessage();
    const serverRetryCount = Number(websocketData.context.websocket.retry_count);
    SoundOwlProperty.WebSocket.retryCount = Number.isInteger(serverRetryCount) && serverRetryCount >= 0
      ? Math.min(serverRetryCount, maxRetryLimit)
      : 7;
    const serverRetryInterval = Number(websocketData.context.websocket.retry_interval);
    const retryInterval = safeRetryInterval(serverRetryInterval);
    if (retryInterval !== Math.floor(serverRetryInterval)) {
      console.warn('Invalid retryInterval received. Falling back to default value of 1000ms.');
    }
    SoundOwlProperty.WebSocket.retryInterval = retryInterval;
    SoundOwlProperty.SoundRegist.RegistDataCount.sound = websocketData.context.regist_data_count.sound;
    SoundOwlProperty.SoundRegist.RegistDataCount.album = websocketData.context.regist_data_count.album;
    SoundOwlProperty.SoundRegist.RegistDataCount.artist = websocketData.context.regist_data_count.artist;
    SoundOwlProperty.SoundRegist.RegistDataCount.analysisSound = websocketData.context.regist_data_count.analysis_sound;
    SoundOwlProperty.SoundRegist.RegistDataCount.undetectedBpm = websocketData.context.regist_data_count.undetected_bpm;
    SoundOwlProperty.SoundRegist.registrationFailures = websocketData.context.registration_failures ?? null;
    SoundOwlProperty.SoundRegist.registStatus = websocketData.context.regist_status;
    SoundOwlProperty.SoundRegist.registStatusStep1 = websocketData.context.regist_status_step1;
    SoundOwlProperty.SoundRegist.registStatusStep2 = websocketData.context.regist_status_step2;
    SoundOwlProperty.WebSocket.status = true;
    SoundOwlProperty.WebSocket.EventTarget.dispatchEvent(new Event('update'));
  };

  SoundOwlProperty.WebSocket.Socket.onclose = function() {
    if(SoundOwlProperty.WebSocket.status) {
      SoundOwlProperty.WebSocket.status = false;
      SoundOwlProperty.WebSocket.EventTarget.dispatchEvent(new Event('change'));
    }
    const retryInterval = safeRetryInterval(SoundOwlProperty.WebSocket.retryInterval);
    reconnectTimer = setTimeout(()=>{
      retryCount++;
      if(retryCount >= SoundOwlProperty.WebSocket.retryCount || retryCount >= maxRetryLimit){
        closeMaxRetryMessage();
        maxRetryMessage = document.createElement('sw-message-button');
        maxRetryMessage.addItem('Close', closeMaxRetryMessage);
        // 初回セットアップの前は表が無く、再読み込みしても同じ警告に戻るので、先にセットアップを案内する。
        maxRetryMessage.value = 'Failed to connect to the server after maximum retries. If the database is not set up yet, finish the setup. Otherwise, reload the page to reconnect.';
        maxRetryMessage.open();
        return;
      }
      connectWebSocket();
    }, retryInterval);
  };
};

const safeRetryInterval = (value) => {
  const interval = Number(value);
  if (!Number.isFinite(interval)) {
    return defaultRetryInterval;
  }
  const rounded = Math.floor(interval);
  if (rounded < minRetryInterval || rounded > maxRetryInterval) {
    return defaultRetryInterval;
  }
  return rounded;
};

export const reconnectWebSocket = () => {
  retryCount = 0;
  if (reconnectTimer != null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const socket = SoundOwlProperty.WebSocket.Socket;
  if (socket && socket.readyState !== WebSocket.CLOSED) {
    socket.onclose = null;
    socket.close();
  }
  SoundOwlProperty.WebSocket.status = false;
  SoundOwlProperty.WebSocket.EventTarget.dispatchEvent(new Event('change'));
  connectWebSocket();
};

connectWebSocket();


