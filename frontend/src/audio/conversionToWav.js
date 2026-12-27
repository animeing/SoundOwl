import { FFmpeg } from '@ffmpeg/ffmpeg';
import { toBlobURL } from '@ffmpeg/util';
import { fetchFile } from '@ffmpeg/util';
import { BASE } from '../utilization/path';
import { BaseFrameWork } from '../base';

let cacheList = new BaseFrameWork.LimitedList(7);

class CacheStruct{
  constructor(url, convert, objectUrl) {
    this.url = url;
    this.convert = convert;
    this.objectUrl = objectUrl;
  }
}

let isLoaded = false;
const ffmpeg = new FFmpeg();
export async function ffmpegInitalize() {
  await ffmpeg.load({
    coreURL: await toBlobURL(`${BASE.FRONT_HOME}js/ffmpeg-core.js`, 'text/javascript'),
    wasmURL: await toBlobURL(`${BASE.FRONT_HOME}js/ffmpeg-core.wasm`, 'application/wasm')
  });
  isLoaded = true;

  cacheList.addEventListener('delete',data=>{
    ffmpeg.deleteFile(data.detail.value.convert);
    URL.revokeObjectURL(data.detail.value.objectUrl);
  });
}

/**
 * 
 * @param {string} url 
 * @returns {CacheStruct}
 */
function findConvertedCacheData(url) {
  for (const cache of cacheList) {
    if(cache.url == url) {
      return cache;
    }
  }
  return false;
}

/**
 * 変換中の URL と、その変換の Promise。同じ曲の変換を重ねて始めないようにする（#464）。
 * @type {Map<string, Promise<string>>}
 */
const runningConversions = new Map();

/**
 * ファイルをWAVに変換してObjectURLを返します。変換済みならキャッシュを、変換中なら実行中の結果を使います。
 * @param {string} url
 * @returns {Promise<string>}
 */
export function conversionToWav(url) {
  let cache = findConvertedCacheData(url);
  if(cache !== false) {
    return Promise.resolve(cache.objectUrl);
  }
  // 変換中に一時停止して再生し直すと、同じ曲の変換をもう一度求められる。FFmpeg の処理は1回で済ませる。
  if(runningConversions.has(url)) {
    return runningConversions.get(url);
  }
  const conversion = convertToWav(url).finally(()=>runningConversions.delete(url));
  runningConversions.set(url, conversion);
  return conversion;
}

/**
 * ファイルを FFmpeg で WAV に変換し、キャッシュに入れて ObjectURL を返します。
 * @param {string} url 
 * @returns {Promise<string>}
 */
async function convertToWav(url) {
  let urlFile = await fetchFile(url);
  await BaseFrameWork.waitForValue(()=>isLoaded, true, 50000);
  let filename = url.split('/').pop();
  await ffmpeg.writeFile(filename, urlFile);
  let convertFileName = filename+'.wav';
  await ffmpeg.exec(['-i', filename, convertFileName]);
  const data = await ffmpeg.readFile(convertFileName);
  ffmpeg.deleteFile(filename);
  let objectUrl = URL.createObjectURL(new Blob([data.buffer], { type: 'audio/wav' }));
  cacheList.add(new CacheStruct(url, convertFileName, objectUrl));
  return objectUrl;
}
