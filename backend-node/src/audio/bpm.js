// 曲のテンポ（BPM）を音から推定する処理です。曲の登録で積まれる解析ジョブ（Step2、AudioWorker）が、
// 音量の解析に続けて analyzeBpm を呼び、結果を sound_link.bpm に保存します（保存は bpmMeasurement.js）。
// 流れ: ffmpeg で先頭最大2分を 11025 Hz モノラルにする → 短い区間ごとの周波数成分から打撃音の強さの列を作る
// → 演奏の細かなずれで山が消えないよう列を少しぼかす → 8秒ずつの区間ごとに列の周期（自己相関の山）を求めて平均し、
// テンポの揺れる曲でも拍の間隔を見つけて BPM にする。拍の無い音源は null を返す。
import { execFile } from 'node:child_process';
import FFT from 'fft.js';

const SECONDS_PER_MINUTE = 60;
// 解析は 11025 Hz モノラルで行う。テンポを決める打撃音の立ち上がりはこの帯域で十分に捉えられ、
// 44.1 kHz ステレオのまま解析するより、ffmpeg の出力量と計算量がおよそ8分の1になる。
const ANALYSIS_SAMPLE_RATE = 11025;
// 曲の先頭から最大2分だけを解析する。テンポを決めるには十分な長さで、
// 長いライブ音源や作業用BGMでもメモリ（約5MB）と時間を一定に抑える。
const MAX_ANALYSIS_SECONDS = 120;
// ffmpeg が出力する f32le の1サンプルのバイト数。
const BYTES_PER_SAMPLE = 4;
// ffmpeg の出力を受け取る上限。2分 × 11025 Hz × 4 byte ≒ 5.3 MB に、余裕として 1.5 倍を見込む。
const MAX_PCM_BYTES = Math.ceil(MAX_ANALYSIS_SECONDS * ANALYSIS_SAMPLE_RATE * BYTES_PER_SAMPLE * 1.5);

// テンポとして選ぶ範囲。遅いバラード（60 前後）から速い曲（200 前後）までの一般的な曲を含め、両端に少し余裕を持たせた。
// 50 BPM より遅い拍は1拍が 1.2 秒を超え、多くの曲では倍の速さの刻みの方がはっきり聞こえるため、候補にしない。
const MIN_BPM = 50;
// 220 BPM より速い候補は1拍が約 0.27 秒（23 フレーム）を下回り、1フレームの誤差がテンポの 4% を超えるうえ、
// 多くは8分音符の刻みを拍と取り違えたものなので、候補にしない。範囲の外の曲は倍・半分のテンポとして読まれる。
const MAX_BPM = 220;
// 4拍が2回以上入らない短い音源（効果音など）ではテンポを決めない。
// 最も遅い MIN_BPM でも、2拍分（2.4 秒）の周期が解析範囲の半分（3 秒）に収まる長さにしている。
const MIN_ANALYSIS_SECONDS = 6;

// 周波数成分を求める区間（窓）の長さ。FFT（fft.js）は2のべき乗の長さでしか計算できないため、べきで指定する。
// 2^10 = 1024 サンプル（約 93 ms）で、低い音（約 11 Hz 刻み）まで分けつつ、打撃音の立ち上がりもぼかしすぎない。
const FRAME_SIZE_BITS = 10;
const FRAME_SIZE = 1 << FRAME_SIZE_BITS;
// 窓をずらす幅。窓の長さの 1/8（128 サンプル、約 11.6 ms）にして、窓を 7/8 ずつ重ねる。
// 窓の長さに連動させ、窓を変えても重なりの割合が変わらないようにしている。
const HOP_SIZE = FRAME_SIZE >> 3;
// 周波数成分の数（直流から上の半分。上半分は実数の入力では鏡写しになる）。
const BIN_COUNT = FRAME_SIZE >> 1;

// テンポ候補の重み。自己相関は倍・半分のテンポでも同じように山ができ、それだけでは区別できないため、
// テンポの対数（オクターブ）上の正規分布で、曲に多い 120 BPM 付近を優先する。
// librosa（音楽解析ライブラリ）のテンポ推定も、同じ形の重み（中心 120 BPM、幅 1 オクターブ）を使っている。
// 幅は合成曲の試験で、キックが1・3拍目の 150 BPM の曲を半分の 75 と読まない 0.6 オクターブにした。
// このため、およそ 80 BPM より遅い曲や 160 BPM より速い曲は、倍・半分のテンポとして読まれることがある
// （合成曲では、四つ打ちの 80 を 160 と読む。境目の速さは曲の拍の型で変わる）。キックとスネアが交互に鳴る曲は、
// 最後に octaveOfAlternation で選び直す（ロックの 160 は 160、74 は 74 と読む）。
const PRIOR_CENTER_BPM = 120;
const PRIOR_OCTAVE_WIDTH = 0.6;
// 打撃音の強さの列をぼかす幅（ガウス関数の標準偏差、フレーム数）。2フレームは約 23 ms。
// 人の演奏やライブ録音では拍が 10〜30 ms ずれ、ぼかさない列（山の幅が約1フレーム）では、それだけで自己相関の山が半分以下になる
// （120 BPM のクリックで 10/20/30 ms ずらすと周期性が 0.59/0.33/0.21 に下がった）。librosa の打撃音の列の刻み（約 23 ms）に合わせた。
const ONSET_SMOOTHING_SIGMA_FRAMES = 2;
// ガウス関数を打ち切る幅（標準偏差の何倍まで使うか）。3倍の外の重みは 1% 未満。
const ONSET_SMOOTHING_RADIUS_SIGMAS = 3;
// 自己相関を区間ごとに求めて平均する時の区間の長さと、ずらす幅（秒）。
// 2分全体で1回だけ求めると、ルバートやライブのテンポの揺れで拍の間隔がずれて山がぼやける。
// librosa のテンポ推定（テンポグラム）も約 8.9 秒の区間ごとに自己相関を求めて平均している。
// 8秒は最も遅い MIN_BPM の4拍分（4.8 秒）を収めつつ、区間の中のテンポの揺れを小さく抑える長さ。
const TEMPOGRAM_WINDOW_SECONDS = 8;
const TEMPOGRAM_HOP_SECONDS = 1;
// 拍の周期性は、拍の間隔とその2〜4倍の間隔の自己相関を平均した値で見る。拍のある曲は拍の倍数の間隔でも山になり、
// 雑音や鯨の声のように周期の無い音では、たまたま1か所が高くても倍数の間隔までは揃わない。
// 1・3拍目だけに強い音がある曲（2拍の周期が強い）も、拍の間隔の倍数として拾える。
const PERIODICITY_HARMONICS = 4;
// 周期性がこれより弱い音源はテンポ無しとする。実際の録音で、周期の無い鯨の歌が 0.023〜0.026、
// 加速し続けるスネアの連打が 0.017〜0.028、テンポが揺れる弦楽合奏が 0.062〜0.079、
// テンポを揺らした吹奏の讃美歌が 0.071 だったため（範囲は音質の違う2つのファイル）、その間で両側に約 1.5 倍の余裕を取った。
// 曲を取りこぼさない側に寄せているため、不規則な雑音や朗読の声には BPM が付くことがある。
const MIN_PERIODICITY = 0.04;
// 不規則な打撃でも偶然に届く周期性の目安（8秒の区間1つの時）。区間の平均は、区間が多いほど偶然の山が小さくなるため、
// 周期性の閾値を この値 ÷ √区間数 と MIN_PERIODICITY の大きい方にする（約57区間＝64秒以上の音源は MIN_PERIODICITY のまま）。
// 拍を置かずに打撃を一様乱数で並べた列（毎秒 1・2.5・5 回、各80回）で、8秒以下の周期性が最大 0.38、
// 95% 点が 0.15〜0.24 だったため、区間1つで 0.3 にした。固定の 0.04 では、8秒以下でこの列の9割以上が通っていた。
const CHANCE_PERIODICITY = 0.3;
// 保存するテンポの裏付けを探す幅。その拍の間隔と倍速・半速の間隔から ±6% の間隔の周期性を見る。
// テンポが ±15% 揺れる合成のピアノ曲で、倍数の間隔の山が 6% ずれていた（140 BPM の半速 70 の山が 64 フレームに出た）ため。
const SUPPORT_TOLERANCE = 0.06;
// 保存するテンポの候補に求める裏付けの強さ（音源の中で最も強い周期性に対する割合）。
// 120 BPM 寄りの重みは倍・半分を区別するためのもので、裏付けの弱い間隔（1.5 拍の間隔など）を重みだけで選ばせないため。
// 拍の注釈付きの実録音415曲の一致数は、0: 279、0.5: 282、0.6: 284、0.7: 288、0.75: 291、0.8: 287、0.9: 289 曲（0.9 では main で合っていた15曲が外れた）。
// 0.7 以上では、テンポの揺れる讃美歌の録音（拍の注釈なし）の値が 105 から揺れの一端の 112 BPM に動いたため、揺れる曲を優先して 0.6 にした。
const MIN_SUPPORT_RATIO = 0.6;
// テンポを選ぶ時、ぼかす前の列の2分全体の自己相関（main の推定と同じもの）に掛ける重み。区間ごとの相関と比べ、大きい方を使う。
// ぼかして区間ごとに求めた相関は、伴奏の 1.5 拍の間隔の山も高くなり、main で合っていた曲をテンポの 2/3 に読んでいた。
// 1 にすると、テンポが ±15% 揺れる合成のピアノ曲で、揺れでずれた2分全体の山を選び許容を外れたため、同じくらいなら区間ごとの相関を優先する。
// 拍の注釈付きの実録音415曲の一致数は、0.8: 284、0.9: 284、1: 283 曲。
const WHOLE_CORRELATION_WEIGHT = 0.9;
// ぼかす前の列の周期性がこれ以上なら、拍のずれが小さい演奏として、倍・半分のどちらで読むかをぼかす前の列で選び直す。
// ぼかした列では、拍の間の弱い音の山も高くなり、四つ打ちの 82 を 164、ロックの 156 を 78 と読んでいた。
// 拍のはっきりした録音（ジャズ・管弦楽など）は 0.32〜0.49、残りのテンポのある録音は 0.12 以下だったため、その間にした。
// 合成曲 236 曲の正解数は 0.2〜0.5 のどれでも同じで、0.1 では揺れるピアノ曲の2曲が外れた。
const STEADY_PERIODICITY = 0.3;
// 倍・半分の間隔の近くで山を探す幅（フレーム数）。整数の間隔を2倍・半分にした時のずれを見込む。
const OCTAVE_SEARCH_FRAMES = 2;
// キックとスネアが交互に鳴る間隔から倍・半分を選び直すための、低音と中音の境目（Hz）。
// 低音はキック・ベース、中音はスネアの胴・歌・伴奏を拾う。高音（2500 Hz〜）はハイハットが拍の間も刻むため使わない。
const LOW_BAND_MAX_HZ = 150;
const MID_BAND_MAX_HZ = 2500;
// 低音と中音の列の相互相関を測る間隔の幅（秒）。拍の間隔を2倍・半分にした時のずれと、キックとスネアのわずかなずれを見込む。
const ALTERNATION_SEARCH_SECONDS = 0.03;
// 選び直すのは、交互に鳴る強さに速さの重みを掛けた点数が、今の拍の 1.3 倍を超える時だけ。
// ギターだけの録音では、ベース音と和音が交互に鳴るだけで倍・半分に動き、合っていた曲が外れるため、差がはっきりした時に限る。
// 拍の注釈付きの実録音415曲 / GTZAN 999曲の一致数（選び直し無しは 284 / 726）は、
// 1.2: 284 / 756、1.3: 286 / 748、1.5: 287 / 739 曲。main で合っていて外れる曲は 1.2: 5、1.3: 3、1.5: 2 曲。
const ALTERNATION_MARGIN = 1.3;
// 遅い方へ選び直す時は、速さの重みを弱める（重みの平方根を掛ける）。120 BPM 寄りの重みが、遅いバラードを倍で読ませるため。
// GTZAN の 80 BPM 未満 117 曲の一致数は、平方根で 53、そのまま（1乗）で 48 曲（選び直し無しは 51）。
// 415曲では平方根で 286、そのままで 288 曲。報告の多い遅い曲を優先して平方根にした。
const SLOWER_ALTERNATION_PRIOR_EXPONENT = 0.5;
// ほぼ無音の音源はテンポ無しとする（-60 dBFS 相当）。
const MIN_RMS = 0.001;
// 拍の間隔を小数まで求め直す時に測る拍の数。長い周期で測るほど、1フレームの誤差の影響が小さくなる。
// 4拍分が解析範囲の半分に収まらない短い音源では2拍分で測る。
const REFINE_BEATS = 4;
const REFINE_BEATS_FOR_SHORT_AUDIO = 2;
// BPM は小数第1位まで返す。
const BPM_DECIMAL_SCALE = 10;

// 振幅を対数に近い尺度にする時の倍率。log(1 + 100 × 振幅) は、小さな音の変化も大きな音の変化も同じくらいに数える。
const LOG_COMPRESSION_GAIN = 100;
// メル尺度（人の音高の感じ方）の折れ目の周波数。これより低い音は周波数の差を、高い音は比を同じくらいに感じる。
const MEL_CORNER_HZ = 700;

// 拍の無い持続音を見分けるための帯域（FFT の周波数成分の番号の境目）。約 21 Hz〜5.5 kHz を1オクターブずつ7つに分ける。
// 鳴り続ける和音や単音でも、解析の窓と音の周期のずれでスペクトルにごく小さな揺れが規則正しく生じ、
// 自己相関は揺れの大きさで割るため、その揺れを拍と取り違える。そこで帯域ごとに約1秒より短い間の音量の揺れを測り、
// どの帯域も揺れていない音源は拍が無いとする。全体の音量ではなく帯域ごとに見るのは、大きな持続音（パッドなど）に
// 小さなドラムが重なった曲でも、キックやハイハットの帯域は大きく揺れるため。
const FLUCTUATION_BAND_EDGES = [2, 8, 16, 32, 64, 128, 256, BIN_COUNT];
// 最も大きい帯域よりこれ以上小さい帯域は、窓の漏れだけでできた揺れやすい値のため数えない。
const FLUCTUATION_BAND_RANGE_DB = 40;
// 帯域ごとの音量の揺れ（dB の二乗平均平方根）の最大がこれより小さい音源は、拍の無い持続音としてテンポ無しとする。
// 合成した和音・正弦波・のこぎり波は最大 0.9 dB 未満、拍のある曲はどれかの帯域が 4 dB 以上揺れる
// （-40 dB に下げた曲、tanh で 16 倍に潰した曲、大きな持続音に半分の音量のドラムを重ねた曲を含む）。
const MIN_BAND_FLUCTUATION_DB = 2;
// 音の無い帯域でも対数（dB）が有限になるよう、帯域のエネルギーに足すごく小さな値（-120 dB 相当）。
const BAND_ENERGY_FLOOR = 1e-12;
// 解析は同じプロセスで API と並んで動くため、この数のフレームごとに処理を譲り、
// 1曲の解析で HTTP や WebSocket の応答を止めない。
const FRAMES_PER_SLICE = 256;

/**
 * ffmpeg で音源を 11025 Hz モノラルの float PCM に変換し、テンポ（BPM）を推定します。
 * @param {string} filePath 解析対象の音声ファイルパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<{bpm:number|null}>} 推定した BPM（小数第1位まで）。拍の周期が見つからない音源は null。
 * ffmpeg が音声を読めない場合は reject します。
 */
function analyzeBpm(filePath, { execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-i', filePath, '-vn', '-t', String(MAX_ANALYSIS_SECONDS),
        '-ac', '1', '-ar', String(ANALYSIS_SAMPLE_RATE), '-f', 'f32le', '-'],
      { encoding: 'buffer', maxBuffer: MAX_PCM_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || '').trim() || error.message));
          return;
        }
        let samples;
        try {
          samples = pcmFromBuffer(stdout);
        } catch (parseError) {
          reject(parseError);
          return;
        }
        estimateBpm(samples, ANALYSIS_SAMPLE_RATE).then((bpm) => resolve({ bpm }), reject);
      },
    );
  });
}

/**
 * ffmpeg の f32le 出力を Float32Array に変換します。端数のバイトは捨てます。
 * @param {Buffer} buffer ffmpeg の標準出力。
 * @returns {Float32Array} モノラルのサンプル列。
 */
function pcmFromBuffer(buffer) {
  const sampleCount = Math.floor(buffer.length / BYTES_PER_SAMPLE);
  const samples = new Float32Array(sampleCount);
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
    samples[sampleIndex] = buffer.readFloatLE(sampleIndex * BYTES_PER_SAMPLE);
  }
  return samples;
}

/**
 * モノラルのサンプル列からテンポを推定します。
 * 短時間スペクトルの増加量（スペクトルフラックス）を打撃音の強さとして求め、8秒ずつの区間の自己相関の平均で
 * 拍の周期があるかを判定し、裏付けのある間隔の中から 120 BPM 付近を優先する重みで拍の間隔を選びます。
 * 2:3・3:2 の候補と、拍のそろった演奏の倍・半分を選び直した後、4拍分（短い音源では2拍分）の周期で精度を上げ、
 * 最後にキックとスネアが交互に鳴る間隔で倍・半分を選び直します。
 * @param {Float32Array|number[]} samples -1〜1 のモノラルサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<number|null>} 推定した BPM（小数第1位まで）。短すぎる・無音・どの帯域も音量が揺れない持続音・拍の周期が弱い音源は null。
 */
async function estimateBpm(samples, sampleRate) {
  if (samples.length < sampleRate * MIN_ANALYSIS_SECONDS || rootMeanSquare(samples) < MIN_RMS) {
    return null;
  }
  const framesPerSecond = sampleRate / HOP_SIZE;
  const { strengths, lowStrengths, midStrengths, envelope, bandFluctuation } = await onsetEnvelope(samples, sampleRate);
  if (bandFluctuation < MIN_BAND_FLUCTUATION_DB) {
    return null;
  }
  const shortestLag = Math.floor(bpmToLag(MAX_BPM, framesPerSecond));
  const longestLag = Math.ceil(bpmToLag(MIN_BPM, framesPerSecond));
  const tempogram = await averagedAutocorrelation(envelope, framesPerSecond, shortestLag, longestLag * PERIODICITY_HARMONICS);
  if (strongestPeriodicity(tempogram, shortestLag, longestLag) < requiredPeriodicity(tempogram)) {
    return null;
  }
  const wholeCorrelations = wholeAutocorrelation(strengths, shortestLag, longestLag);
  const selectionCorrelations = wholeCorrelations.map((whole, lag) => Math.max(WHOLE_CORRELATION_WEIGHT * whole, tempogram.correlations[lag]));
  const beatLag = supportedBeatLag(tempogram, shortestLag, longestLag, framesPerSecond, selectionCorrelations);
  const supportedLag = threeToTwoAlternative(tempogram, wholeCorrelations, beatLag, shortestLag, longestLag, framesPerSecond);
  const unsmoothedTempogram = await averagedAutocorrelation(strengths, framesPerSecond, shortestLag, longestLag * PERIODICITY_HARMONICS);
  const lag = octaveOfSteadyBeat(unsmoothedTempogram, supportedLag, shortestLag, longestLag, framesPerSecond);
  const finalLag = octaveOfAlternation(lowStrengths, midStrengths, refineLag(envelope, lag), framesPerSecond);
  const bpm = lagToBpm(finalLag, framesPerSecond);
  return Math.round(bpm * BPM_DECIMAL_SCALE) / BPM_DECIMAL_SCALE;
}

/**
 * 拍の間隔（フレーム数）を BPM にします。
 * @param {number} lag 拍の間隔（フレーム数、小数可）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} BPM。
 */
function lagToBpm(lag, framesPerSecond) {
  return (SECONDS_PER_MINUTE * framesPerSecond) / lag;
}

/**
 * BPM を拍の間隔（フレーム数、小数を含む）にします。
 * @param {number} bpm テンポ。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} 拍の間隔（フレーム数）。
 */
function bpmToLag(bpm, framesPerSecond) {
  return (SECONDS_PER_MINUTE * framesPerSecond) / bpm;
}

/**
 * テンポ候補の重み（PRIOR_CENTER_BPM で 1、そこから1オクターブ離れるごとに小さくなる）を求めます。
 * @param {number} bpm テンポ候補。
 * @returns {number} 0〜1 の重み。
 */
function tempoPriorWeight(bpm) {
  const octavesFromCenter = Math.log2(bpm / PRIOR_CENTER_BPM);
  return Math.exp(-0.5 * (octavesFromCenter / PRIOR_OCTAVE_WIDTH) ** 2);
}

/**
 * MIN_BPM〜MAX_BPM の範囲で、周期性に裏付けられた拍の間隔のうち、選ぶための相関（selectionCorrelations）に重みを掛けた値が最も大きいものを選びます。
 * 裏付けとは、その間隔か、倍速・半速に当たる間隔（間隔の半分・2倍）の周期性が requiredSupport 以上であることです。
 * 判定を通した周期と関係の無い、1か所だけ相関の高い間隔や、裏付けの弱い間隔をテンポとして保存しないためです。
 * 最も強い周期性を持つ間隔自身は必ず裏付けを持つので、どれかが選ばれます。
 * 短い音源で判定の閾値（requiredPeriodicity）を上げても、裏付けの下限は MIN_PERIODICITY のままにします。下限も上げると、
 * テンポの揺れる26秒の讃美歌の録音で選ぶ値が 105 から 112 BPM に動いたためです（この録音には、どちらが正しいかを決められる拍の注釈がありません）。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {number} shortestLag 探す最も短い拍の間隔（MAX_BPM、フレーム数）。
 * @param {number} longestLag 探す最も長い拍の間隔（MIN_BPM、フレーム数）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @param {Float64Array} [selectionCorrelations] 選ぶための相関。省略時は区間ごとの自己相関の平均。
 * @returns {number} 選んだ拍の間隔（フレーム数）。
 */
function supportedBeatLag(tempogram, shortestLag, longestLag, framesPerSecond, selectionCorrelations = tempogram.correlations) {
  const support = requiredSupport(tempogram, shortestLag, longestLag);
  let best = { lag: shortestLag, score: -Infinity };
  for (let lag = shortestLag; lag <= longestLag; lag++) {
    if (beatSupport(tempogram, lag, shortestLag, longestLag) < support) {
      continue;
    }
    const score = selectionCorrelations[lag] * tempoPriorWeight(lagToBpm(lag, framesPerSecond));
    if (score > best.score) {
      best = { lag, score };
    }
  }
  return best.lag;
}

/**
 * テンポの候補に求める裏付けの強さを求めます。最も強い周期性の MIN_SUPPORT_RATIO 倍と MIN_PERIODICITY の大きい方です。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {number} shortestLag 最も短い拍の間隔（フレーム数）。
 * @param {number} longestLag 最も長い拍の間隔（フレーム数）。
 * @returns {number} 裏付けの下限。
 */
function requiredSupport(tempogram, shortestLag, longestLag) {
  return Math.max(MIN_PERIODICITY, MIN_SUPPORT_RATIO * strongestPeriodicity(tempogram, shortestLag, longestLag));
}

/**
 * 選んだ拍の間隔と 2:3・3:2 の関係にある間隔（±SUPPORT_TOLERANCE）のうち、ぼかす前の列の2分全体の自己相関に
 * 120 BPM 寄りの重みを掛けた値が最も大きいものを選び直します（裏付けが requiredSupport 以上の間隔だけ）。
 * ギターの伴奏のように 1.5 拍ごとに強い音がある曲では、ぼかして区間ごとに求めた相関で 1.5 拍の間隔が拍と同じくらい高くなり、
 * テンポの 2/3 に読んでいた（拍の注釈付きの実録音で、main で合っていた 154・142・130 BPM の曲を 103・95・87 と読んだ）。
 * 2分全体の相関（main の推定と同じ）では、拍の間隔の方が高い。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {Float64Array} wholeCorrelations wholeAutocorrelation の結果。
 * @param {number} beatLag supportedBeatLag で選んだ拍の間隔（フレーム数）。
 * @param {number} shortestLag 探す最も短い拍の間隔（フレーム数）。
 * @param {number} longestLag 探す最も長い拍の間隔（フレーム数）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} 拍の間隔（フレーム数）。
 */
function threeToTwoAlternative(tempogram, wholeCorrelations, beatLag, shortestLag, longestLag, framesPerSecond) {
  const support = requiredSupport(tempogram, shortestLag, longestLag);
  const score = (lag) => wholeCorrelations[lag] * tempoPriorWeight(lagToBpm(lag, framesPerSecond));
  let best = { lag: beatLag, score: score(beatLag) };
  for (const ratio of [2 / 3, 3 / 2]) {
    const firstLag = Math.max(shortestLag, Math.ceil(beatLag * ratio * (1 - SUPPORT_TOLERANCE)));
    const lastLag = Math.min(longestLag, Math.floor(beatLag * ratio * (1 + SUPPORT_TOLERANCE)));
    for (let lag = firstLag; lag <= lastLag; lag++) {
      if (beatSupport(tempogram, lag, shortestLag, longestLag) >= support && score(lag) > best.score) {
        best = { lag, score: score(lag) };
      }
    }
  }
  return best.lag;
}

/**
 * ぼかす前の打撃音の強さの列から平均を引き、2分全体で1回だけ自己相関を求め、0ずらしの値で割ります（main の推定と同じ求め方）。
 * @param {Float32Array} strengths ぼかす前の打撃音の強さの列。
 * @param {number} shortestLag 求める最も短いずらし幅（フレーム数）。
 * @param {number} longestLag 求める最も長いずらし幅（フレーム数）。
 * @returns {Float64Array} ずらし幅ごとの値（shortestLag 未満は 0）。列が一定（0ずらしが 0）の時はすべて 0。
 */
function wholeAutocorrelation(strengths, shortestLag, longestLag) {
  const values = Float32Array.from(strengths);
  subtractMean(values);
  const zeroLagCorrelation = autocorrelation(values, 0);
  const correlations = new Float64Array(longestLag + 1);
  if (zeroLagCorrelation > 0) {
    for (let lag = shortestLag; lag <= longestLag && lag < values.length; lag++) {
      correlations[lag] = autocorrelation(values, lag) / zeroLagCorrelation;
    }
  }
  return correlations;
}

/**
 * 拍の間隔の裏付けとして、その間隔と、倍速・半速に当たる間隔（半分・2倍）の近く（±SUPPORT_TOLERANCE）の周期性の最大を求めます。
 * 近くまで見るのは、テンポが揺れる曲では倍数の間隔の山も揺れの分だけずれるためです。探す範囲の外の間隔は使いません。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {number} lag 拍の間隔（フレーム数）。
 * @param {number} shortestLag 探す最も短い拍の間隔（フレーム数）。
 * @param {number} longestLag 探す最も長い拍の間隔（フレーム数）。
 * @returns {number} 周期性の最大。
 */
function beatSupport(tempogram, lag, shortestLag, longestLag) {
  let support = -Infinity;
  for (const relatedLag of [lag, lag * 2, lag / 2]) {
    const from = Math.max(shortestLag, Math.ceil(relatedLag * (1 - SUPPORT_TOLERANCE)));
    const to = Math.min(longestLag, Math.floor(relatedLag * (1 + SUPPORT_TOLERANCE)));
    for (let nearbyLag = from; nearbyLag <= to; nearbyLag++) {
      support = Math.max(support, periodicityAt(tempogram, nearbyLag));
    }
  }
  return support;
}

/**
 * 拍のずれが小さい演奏（ぼかす前の列の周期性が STEADY_PERIODICITY 以上）で、選んだ拍の間隔とその2倍・半分のうち、
 * ぼかす前の列の自己相関に 120 BPM 寄りの重みを掛けた値が最も大きいものを選び直します。拍がずれる演奏では選び直しません。
 * @param {{correlations:Float64Array,longestComputedLag:number}} unsmoothedTempogram ぼかす前の列の averagedAutocorrelation の結果。
 * @param {number} supportedLag supportedBeatLag で選んだ拍の間隔（フレーム数）。
 * @param {number} shortestLag 探す最も短い拍の間隔（フレーム数）。
 * @param {number} longestLag 探す最も長い拍の間隔（フレーム数）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} 拍の間隔（フレーム数）。
 */
function octaveOfSteadyBeat(unsmoothedTempogram, supportedLag, shortestLag, longestLag, framesPerSecond) {
  if (strongestPeriodicity(unsmoothedTempogram, shortestLag, longestLag) < STEADY_PERIODICITY) {
    return supportedLag;
  }
  let bestLag = supportedLag;
  let bestScore = -Infinity;
  for (const octaveLag of [supportedLag, supportedLag * 2, supportedLag / 2]) {
    const firstLag = Math.max(shortestLag, Math.floor(octaveLag) - OCTAVE_SEARCH_FRAMES);
    const lastLag = Math.min(longestLag, Math.ceil(octaveLag) + OCTAVE_SEARCH_FRAMES);
    for (let lag = firstLag; lag <= lastLag; lag++) {
      const score = unsmoothedTempogram.correlations[lag] * tempoPriorWeight(lagToBpm(lag, framesPerSecond));
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
  }
  return bestLag;
}

/**
 * キックとスネアが交互に鳴る間隔から、倍・半分のどちらで読むかを選び直します。
 * 全周波数を合計した列では、キック・スネア・ハイハットが同じ山になり、交互に鳴る2つの音を区別できません。
 * そこで、低音（キック・ベース）の打撃音の、拍の間隔だけ後に中音（スネアの胴など）が鳴る強さと、その逆の強さを相互相関で測り、平均します。
 * まず半分の間隔（速い方）を、次に倍の間隔（遅い方、重みを弱める）を、今の拍と比べ、点数が ALTERNATION_MARGIN 倍を超えた方へ移します。
 * 歌と伴奏だけの曲のように低音と中音が交互に鳴らない曲では、どちらも超えず、今の拍のままです。
 * @param {Float32Array} lowStrengths 低音の打撃音の強さの列
 * @param {Float32Array} midStrengths 中音の打撃音の強さの列
 * @param {number} lag 今の拍の間隔（フレーム数、小数可）
 * @param {number} framesPerSecond 1秒あたりのフレーム数
 * @returns {number} 選び直した拍の間隔（フレーム数）
 */
function octaveOfAlternation(lowStrengths, midStrengths, lag, framesPerSecond) {
  const low = normalizedSeries(lowStrengths);
  const mid = normalizedSeries(midStrengths);
  const searchFrames = Math.max(1, Math.round(ALTERNATION_SEARCH_SECONDS * framesPerSecond));
  const alternationAt = (octaveLag) =>
    (bestCrossCorrelation(low, mid, octaveLag, searchFrames) + bestCrossCorrelation(mid, low, octaveLag, searchFrames)) / 2;
  // 今の拍で交互に鳴る強さが負（ずれている）の時は 0 として比べる。負の値に倍率を掛けると、弱い候補でも越えてしまうため。
  const currentAlternation = Math.max(0, alternationAt(lag));
  const currentWeight = tempoPriorWeight(lagToBpm(lag, framesPerSecond));
  const fasterLag = lag / 2;
  const fasterBpm = lagToBpm(fasterLag, framesPerSecond);
  if (fasterBpm <= MAX_BPM && alternationAt(fasterLag) * tempoPriorWeight(fasterBpm) > ALTERNATION_MARGIN * currentAlternation * currentWeight) {
    return fasterLag;
  }
  const slowerLag = lag * 2;
  const slowerBpm = lagToBpm(slowerLag, framesPerSecond);
  if (
    slowerBpm >= MIN_BPM &&
    alternationAt(slowerLag) * tempoPriorWeight(slowerBpm) ** SLOWER_ALTERNATION_PRIOR_EXPONENT >
      ALTERNATION_MARGIN * currentAlternation * currentWeight ** SLOWER_ALTERNATION_PRIOR_EXPONENT
  ) {
    return slowerLag;
  }
  return lag;
}
/**
 * 列から平均を引き、長さ（2乗和の平方根）を1にします。2つの列の相互相関を -1〜1 で比べるために使います。
 * @param {Float32Array} series 列
 * @returns {Float64Array} 平均0・長さ1の列（全て同じ値なら全て0）
 */
function normalizedSeries(series) {
  let mean = 0;
  for (const value of series) {
    mean += value;
  }
  mean /= series.length;
  const normalized = new Float64Array(series.length);
  let energy = 0;
  for (let index = 0; index < series.length; index++) {
    normalized[index] = series[index] - mean;
    energy += normalized[index] * normalized[index];
  }
  const scale = energy > 0 ? 1 / Math.sqrt(energy) : 0;
  for (let index = 0; index < normalized.length; index++) {
    normalized[index] *= scale;
  }
  return normalized;
}
/**
 * first の後、centerLag の前後 searchFrames フレームの間隔で second が続く強さ（相互相関の最大値）を求めます。
 * @param {Float64Array} first 先に鳴る列（平均0・長さ1）
 * @param {Float64Array} second 後に鳴る列（平均0・長さ1）
 * @param {number} centerLag 間隔（フレーム数、小数可）
 * @param {number} searchFrames 前後に探す幅（フレーム数）
 * @returns {number} 相互相関の最大値
 */
function bestCrossCorrelation(first, second, centerLag, searchFrames) {
  let best = -Infinity;
  const lastLag = Math.min(first.length - 1, Math.ceil(centerLag) + searchFrames);
  for (let lag = Math.max(1, Math.floor(centerLag) - searchFrames); lag <= lastLag; lag++) {
    let sum = 0;
    for (let index = 0; index + lag < first.length; index++) {
      sum += first[index] * second[index + lag];
    }
    best = Math.max(best, sum);
  }
  return best;
}
/**
 * 1つの拍の間隔の周期性を求めます。その間隔と2〜PERIODICITY_HARMONICS 倍の間隔の自己相関の平均で、区間より長い倍数の間隔は使いません。
 * ただし、その間隔自身の自己相関の方が小さい時はそちらにします。2回だけの打撃（4倍の間隔に1組だけ山がある）のように、
 * その間隔で繰り返していない列を、倍数の間隔の1組の山だけで周期があるとしないためです。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {number} lag 拍の間隔（フレーム数）。区間より短いこと。
 * @returns {number} 周期性。
 */
function periodicityAt({ correlations, longestComputedLag }, lag) {
  let correlationSum = 0;
  let harmonicCount = 0;
  for (let multiple = 1; multiple <= PERIODICITY_HARMONICS && lag * multiple <= longestComputedLag; multiple++) {
    correlationSum += correlations[lag * multiple];
    harmonicCount++;
  }
  return Math.min(correlations[lag], correlationSum / harmonicCount);
}

/**
 * 拍があると判定する周期性の閾値を求めます。CHANCE_PERIODICITY ÷ √区間数 と MIN_PERIODICITY の大きい方です。
 * 短い音源は平均する区間が少なく、不規則な打撃でも偶然に周期性が高くなるため、閾値を上げます。
 * @param {{windowCount:number}} tempogram averagedAutocorrelation の結果。
 * @returns {number} 閾値。
 */
function requiredPeriodicity({ windowCount }) {
  return Math.max(MIN_PERIODICITY, CHANCE_PERIODICITY / Math.sqrt(Math.max(1, windowCount)));
}

/**
 * 拍の周期性（periodicityAt）の、拍の間隔の候補の中での最大を求めます。
 * @param {{correlations:Float64Array,longestComputedLag:number}} tempogram averagedAutocorrelation の結果。
 * @param {number} shortestLag 最も短い拍の間隔（フレーム数）。
 * @param {number} longestLag 最も長い拍の間隔（フレーム数）。
 * @returns {number} 拍の周期性の最大。
 */
function strongestPeriodicity(tempogram, shortestLag, longestLag) {
  let strongest = -Infinity;
  for (let lag = shortestLag; lag <= longestLag; lag++) {
    strongest = Math.max(strongest, periodicityAt(tempogram, lag));
  }
  return strongest;
}

/**
 * 打撃音の強さの列を TEMPOGRAM_WINDOW_SECONDS ずつの区間に分け（TEMPOGRAM_HOP_SECONDS ずつずらす）、区間ごとに平均を引いて
 * 自己相関を求め、ずらし幅ごとの全区間の合計を、0ずらしの合計で割ります。
 * 打撃音の強い区間ほど重く数えるため、拍の明瞭な区間が短く、残りが拍の無い持続音の曲でも、持続音の区間の揺れで拍が薄まりません
 * （区間ごとに割ってから平均すると、どの区間も同じ重さになり、100 BPM の曲が 200 BPM になった）。
 * 音の無い区間は数えません。列が区間より短い時は、列全体を1つの区間にします。
 * @param {Float32Array} envelope 打撃音の強さの列。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @param {number} shortestLag 求める最も短いずらし幅（フレーム数）。
 * @param {number} longestLag 求める最も長いずらし幅（フレーム数）。区間の長さ未満に切り詰めます。
 * @returns {Promise<{correlations:Float64Array,longestComputedLag:number,windowCount:number}>} ずらし幅ごとの平均と、
 * 実際に求めた最も長いずらし幅と、平均した（音のある）区間の数。
 * 全区間に音が無い時は、平均はすべて 0（周期性が無い）。
 */
async function averagedAutocorrelation(envelope, framesPerSecond, shortestLag, longestLag) {
  const windowLength = Math.min(envelope.length, Math.round(TEMPOGRAM_WINDOW_SECONDS * framesPerSecond));
  const windowHop = Math.round(TEMPOGRAM_HOP_SECONDS * framesPerSecond);
  const longestComputedLag = Math.min(longestLag, windowLength - 1);
  const correlations = new Float64Array(longestComputedLag + 1);
  const windowValues = new Float32Array(windowLength);
  let zeroLagSum = 0;
  let windowCount = 0;
  for (let windowStart = 0; windowStart + windowLength <= envelope.length; windowStart += windowHop) {
    windowValues.set(envelope.subarray(windowStart, windowStart + windowLength));
    subtractMean(windowValues);
    const zeroLagCorrelation = autocorrelation(windowValues, 0);
    if (zeroLagCorrelation > 0) {
      for (let lag = shortestLag; lag <= longestComputedLag; lag++) {
        correlations[lag] += autocorrelation(windowValues, lag);
      }
      zeroLagSum += zeroLagCorrelation;
      windowCount++;
    }
    // 1区間の計算は数 ms かかるため、区間ごとに処理を譲り、HTTP や WebSocket の応答を止めない。
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (zeroLagSum > 0) {
    for (let lag = shortestLag; lag <= longestComputedLag; lag++) {
      correlations[lag] /= zeroLagSum;
    }
  }
  return { correlations, longestComputedLag, windowCount };
}

/**
 * 整数の拍間隔を、4拍分（短い音源では2拍分）の周期の頂点から小数まで求め直します。
 * 長い周期で測るほど、1フレームの誤差が拍間隔に与える影響が小さくなります。
 * 解析する音源は MIN_ANALYSIS_SECONDS 以上あるため、最も遅い MIN_BPM でも2拍分は必ず収まります。
 * @param {Float32Array} envelope 打撃音の強さの列。
 * @param {number} lag 整数の拍間隔（フレーム数）。
 * @returns {number} 小数を含む拍間隔（フレーム数）。
 */
function refineLag(envelope, lag) {
  // 4拍分の周期の前後4フレームを探し、さらにその頂点の左右1フレームを使う。自己相関は列の半分より長くずらすと
  // 重なる部分が少なく不安定になるため、使う最も長いずらし幅が列の半分に収まる時だけ4拍分で測る。
  const longestLagUsed = lag * REFINE_BEATS + REFINE_BEATS + 1;
  const beats = longestLagUsed < envelope.length / 2 ? REFINE_BEATS : REFINE_BEATS_FOR_SHORT_AUDIO;
  const expectedPeakLag = lag * beats;
  let peakLag = expectedPeakLag;
  for (let candidateLag = expectedPeakLag - beats; candidateLag <= expectedPeakLag + beats; candidateLag++) {
    if (autocorrelation(envelope, candidateLag) > autocorrelation(envelope, peakLag)) {
      peakLag = candidateLag;
    }
  }
  // 頂点と左右の値を放物線で結び、頂点の位置を小数まで求める（ずれは左右半フレームまでに抑える）。
  const left = autocorrelation(envelope, peakLag - 1);
  const middle = autocorrelation(envelope, peakLag);
  const right = autocorrelation(envelope, peakLag + 1);
  const curvature = left - 2 * middle + right;
  const peakOffset = curvature < 0 ? (0.5 * (left - right)) / curvature : 0;
  return (peakLag + Math.max(-0.5, Math.min(0.5, peakOffset))) / beats;
}

/**
 * 打撃音の強さの列（オンセット包絡）と、帯域ごとの音量の揺れを求めます。
 * 打撃音の強さは、スペクトルフラックス（spectralFrames）から約1秒の移動平均を引いて負の値を0にし、
 * 演奏のずれで山が消えないよう少しぼかして（smoothEnvelope）、全体の平均を引いたものです。
 * @param {Float32Array|number[]} samples モノラルのサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{strengths:Float32Array,envelope:Float32Array,bandFluctuation:number}>} HOP_SIZE ごとの打撃音の強さ（ぼかす前の strengths と、
 * ぼかして平均を引いた envelope）と、帯域ごとの音量の揺れの最大（dB）。
 */
async function onsetEnvelope(samples, sampleRate) {
  const { spectralFlux, lowFlux, midFlux, bandLevels } = await spectralFrames(samples, sampleRate);
  // 前後約0.5秒（合わせて約1秒）の平均を取る半径（フレーム数）。
  const averageRadius = Math.round(sampleRate / HOP_SIZE / 2);
  const bandFluctuation = largestBandFluctuation(bandLevels, averageRadius);

  // 曲の盛り上がりのようなゆっくりした変化を除き、平均より強い瞬間（打撃音）だけを残す。
  const strengths = onsetStrengths(spectralFlux, averageRadius);
  // 低音と中音の列は、キックとスネアが交互に鳴る間隔を測るためだけに使う。
  const lowStrengths = onsetStrengths(lowFlux, averageRadius);
  const midStrengths = onsetStrengths(midFlux, averageRadius);
  const envelope = smoothEnvelope(strengths, ONSET_SMOOTHING_SIGMA_FRAMES);
  // 全体の平均を引いておく。正の値だけの列のままでは、周期と無関係な雑音でも自己相関が大きくなる。
  subtractMean(envelope);
  return { strengths, lowStrengths, midStrengths, envelope, bandFluctuation };
}
/**
 * 周波数成分の増えた分の列から、前後約1秒の平均を引き、平均より強い瞬間（打撃音）だけを残します。
 * @param {Float32Array} flux 増えた分の列
 * @param {number} averageRadius 平均を取る半径（フレーム数）
 * @returns {Float32Array} 打撃音の強さの列
 */
function onsetStrengths(flux, averageRadius) {
  const localAverages = movingAverages(flux, averageRadius);
  const strengths = new Float32Array(flux.length);
  for (let frameIndex = 0; frameIndex < flux.length; frameIndex++) {
    strengths[frameIndex] = Math.max(0, flux[frameIndex] - localAverages[frameIndex]);
  }
  return strengths;
}

/**
 * 窓をずらしながら各フレームの周波数成分を求め、スペクトルフラックスと帯域ごとの音量を返します。
 * スペクトルフラックスは、各周波数の対数振幅が前のフレームより増えた分を、メル尺度の重みを付けて合計した値です。
 * @param {Float32Array|number[]} samples モノラルのサンプル列（FRAME_SIZE 以上）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{spectralFlux:Float32Array,bandLevels:Float32Array[]}>} フレームごとのスペクトルフラックスと、帯域ごとの音量（dB）の列。
 */
async function spectralFrames(samples, sampleRate) {
  const frameCount = Math.floor((samples.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const window = hannWindow(FRAME_SIZE);
  const binWeights = melBinWeights(sampleRate);
  const bandOfBin = bandIndexOfBins();
  const bandCount = FLUCTUATION_BAND_EDGES.length - 1;
  // 周波数成分は npm の fft.js（基数4の FFT）で求める。入力が実数だけなので、左半分だけを計算する realTransform を使う。
  const fft = new FFT(FRAME_SIZE);
  const frame = new Float64Array(FRAME_SIZE);
  const spectrum = fft.createComplexArray();
  let previousLogMagnitudes = new Float64Array(BIN_COUNT);
  let currentLogMagnitudes = new Float64Array(BIN_COUNT);
  const bandEnergy = new Float64Array(bandCount);
  const spectralFlux = new Float32Array(frameCount);
  const lowFlux = new Float32Array(frameCount);
  const midFlux = new Float32Array(frameCount);
  const lowBandEndBin = Math.ceil((LOW_BAND_MAX_HZ * FRAME_SIZE) / sampleRate);
  const midBandEndBin = Math.ceil((MID_BAND_MAX_HZ * FRAME_SIZE) / sampleRate);
  const bandLevels = Array.from({ length: bandCount }, () => new Float32Array(frameCount));

  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    if (frameIndex % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    loadWindowedFrame(samples, frameIndex * HOP_SIZE, window, frame);
    fft.realTransform(spectrum, frame);
    bandEnergy.fill(0);
    let weightedIncreaseSum = 0;
    let lowIncreaseSum = 0;
    let midIncreaseSum = 0;
    for (let bin = 1; bin < BIN_COUNT; bin++) {
      // fft.js の出力は実部と虚部を交互に並べた列（bin 番目の実部が 2*bin、虚部が 2*bin+1）。
      const magnitude = Math.hypot(spectrum[2 * bin], spectrum[2 * bin + 1]);
      currentLogMagnitudes[bin] = Math.log1p(LOG_COMPRESSION_GAIN * magnitude);
      const increase = currentLogMagnitudes[bin] - previousLogMagnitudes[bin];
      if (frameIndex > 0 && increase > 0) {
        const weightedIncrease = increase * binWeights[bin];
        weightedIncreaseSum += weightedIncrease;
        if (bin < lowBandEndBin) {
          lowIncreaseSum += weightedIncrease;
        } else if (bin < midBandEndBin) {
          midIncreaseSum += weightedIncrease;
        }
      }
      if (bandOfBin[bin] >= 0) {
        bandEnergy[bandOfBin[bin]] += magnitude * magnitude;
      }
    }
    spectralFlux[frameIndex] = weightedIncreaseSum;
    lowFlux[frameIndex] = lowIncreaseSum;
    midFlux[frameIndex] = midIncreaseSum;
    for (let band = 0; band < bandCount; band++) {
      bandLevels[band][frameIndex] = 10 * Math.log10(bandEnergy[band] + BAND_ENERGY_FLOOR);
    }
    [previousLogMagnitudes, currentLogMagnitudes] = [currentLogMagnitudes, previousLogMagnitudes];
  }
  return { spectralFlux, lowFlux, midFlux, bandLevels };
}

/**
 * サンプル列の offset から FRAME_SIZE 分に窓関数を掛け、FFT の入力に入れます。
 * @param {Float32Array|number[]} samples モノラルのサンプル列。
 * @param {number} offset 窓の先頭のサンプル位置。
 * @param {Float64Array} window 窓関数。
 * @param {Float64Array} frame FFT に渡す長さ FRAME_SIZE の実数の列（書き換える）。
 */
function loadWindowedFrame(samples, offset, window, frame) {
  for (let positionInFrame = 0; positionInFrame < FRAME_SIZE; positionInFrame++) {
    frame[positionInFrame] = samples[offset + positionInFrame] * window[positionInFrame];
  }
}

/**
 * ハン窓を作ります。窓の両端を0に近づけ、区間の切れ目で生じる偽の周波数成分を抑えます。
 * @param {number} size 窓の長さ。
 * @returns {Float64Array} 0〜1 の窓関数。
 */
function hannWindow(size) {
  const window = new Float64Array(size);
  for (let positionInFrame = 0; positionInFrame < size; positionInFrame++) {
    window[positionInFrame] = 0.5 - 0.5 * Math.cos((2 * Math.PI * positionInFrame) / size);
  }
  return window;
}

/**
 * 周波数成分ごとの重みを作ります。等間隔の FFT の各成分をそのまま足すと成分の多い高音域（ハイハットなど）が支配するため、
 * メル尺度の幅で重み付けし、低音・中音域の打撃音（キック・スネア）も同じくらい効くようにします。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Float64Array} 周波数成分の番号ごとの重み（直流の0番は使わない）。
 */
function melBinWeights(sampleRate) {
  const weights = new Float64Array(BIN_COUNT);
  for (let bin = 1; bin < BIN_COUNT; bin++) {
    const frequencyHz = (bin * sampleRate) / FRAME_SIZE;
    weights[bin] = 1 / (MEL_CORNER_HZ + frequencyHz);
  }
  return weights;
}

/**
 * 周波数成分の番号から、音量の揺れを測る帯域の番号を引く表を作ります。どの帯域にも入らない成分は -1 です。
 * @returns {Int8Array} 周波数成分の番号ごとの帯域の番号。
 */
function bandIndexOfBins() {
  const bandOfBin = new Int8Array(BIN_COUNT).fill(-1);
  for (let band = 0; band < FLUCTUATION_BAND_EDGES.length - 1; band++) {
    bandOfBin.fill(band, FLUCTUATION_BAND_EDGES[band], FLUCTUATION_BAND_EDGES[band + 1]);
  }
  return bandOfBin;
}

/**
 * 帯域ごとの短い音量の揺れのうち、最も大きいものを返します。最も大きい帯域より FLUCTUATION_BAND_RANGE_DB 以上小さい帯域は数えません。
 * @param {Float32Array[]} bandLevels 帯域ごとの音量（dB）の列。
 * @param {number} averageRadius 平均を取る前後のフレーム数。
 * @returns {number} 揺れの最大（dB）。
 */
function largestBandFluctuation(bandLevels, averageRadius) {
  const bandMeans = bandLevels.map((levels) => levels.reduce((levelSum, level) => levelSum + level, 0) / levels.length);
  const loudestBandMean = Math.max(...bandMeans);
  let largestFluctuation = 0;
  bandLevels.forEach((levels, band) => {
    if (bandMeans[band] >= loudestBandMean - FLUCTUATION_BAND_RANGE_DB) {
      largestFluctuation = Math.max(largestFluctuation, shortTermFluctuation(levels, averageRadius));
    }
  });
  return largestFluctuation;
}

/**
 * フレームごとの値の各位置について、前後 radius 個（列の端では収まる分だけ）の平均を求めます。
 * 平均を取る範囲を1つずつずらしながら、入る値を足し、出る値を引いて合計を保ちます。
 * @param {Float32Array} frameSeries フレームごとに並んだ値の列（打撃音の強さ、1つの帯域の音量 dB）。
 * @param {number} radius 平均を取る前後の個数。
 * @returns {Float64Array} 各位置の移動平均。
 */
function movingAverages(frameSeries, radius) {
  const averages = new Float64Array(frameSeries.length);
  let rangeSum = 0;
  let rangeStart = 0;
  let rangeEnd = 0;
  for (let center = 0; center < frameSeries.length; center++) {
    while (rangeEnd < frameSeries.length && rangeEnd <= center + radius) {
      rangeSum += frameSeries[rangeEnd];
      rangeEnd++;
    }
    while (rangeStart < center - radius) {
      rangeSum -= frameSeries[rangeStart];
      rangeStart++;
    }
    averages[center] = rangeSum / (rangeEnd - rangeStart);
  }
  return averages;
}

/**
 * 1つの帯域の音量について、前後 radius 個の平均との差の二乗平均平方根を求めます。ゆっくりした変化は平均に含まれ、短い揺れだけが残ります。
 * @param {Float32Array} bandLevelsDb 1つの帯域のフレームごとの音量（dB）。
 * @param {number} radius 平均を取る前後の個数。
 * @returns {number} 短い揺れの大きさ。
 */
function shortTermFluctuation(bandLevelsDb, radius) {
  const averages = movingAverages(bandLevelsDb, radius);
  let squaredDifferenceSum = 0;
  for (let position = 0; position < bandLevelsDb.length; position++) {
    const difference = bandLevelsDb[position] - averages[position];
    squaredDifferenceSum += difference * difference;
  }
  return Math.sqrt(squaredDifferenceSum / bandLevelsDb.length);
}

/**
 * 打撃音の強さの列をガウス関数でぼかします。列の端では、列の中にある分の重みで割ります。
 * @param {Float32Array} strengths 打撃音の強さの列。
 * @param {number} sigma ガウス関数の標準偏差（フレーム数）。
 * @returns {Float32Array} ぼかした列。
 */
function smoothEnvelope(strengths, sigma) {
  const radius = Math.ceil(sigma * ONSET_SMOOTHING_RADIUS_SIGMAS);
  const weights = Array.from({ length: 2 * radius + 1 }, (_, index) => Math.exp(-0.5 * ((index - radius) / sigma) ** 2));
  const smoothed = new Float32Array(strengths.length);
  for (let center = 0; center < strengths.length; center++) {
    let weightedSum = 0;
    let weightSum = 0;
    const first = Math.max(0, center - radius);
    const last = Math.min(strengths.length - 1, center + radius);
    for (let position = first; position <= last; position++) {
      const weight = weights[position - center + radius];
      weightedSum += strengths[position] * weight;
      weightSum += weight;
    }
    smoothed[center] = weightedSum / weightSum;
  }
  return smoothed;
}

/**
 * 打撃音の強さの列から、全体の平均をその場で引きます。
 * @param {Float32Array} envelope 打撃音の強さの列（オンセット包絡）、またはその一区間。
 */
function subtractMean(envelope) {
  let strengthSum = 0;
  for (let position = 0; position < envelope.length; position++) {
    strengthSum += envelope[position];
  }
  const mean = strengthSum / envelope.length;
  for (let position = 0; position < envelope.length; position++) {
    envelope[position] -= mean;
  }
}

/**
 * 打撃音の強さの列の自己相関（lag だけずらした列との積の平均）を求めます。呼び出し側は lag を列の長さ未満にします。
 * @param {Float32Array} envelope 打撃音の強さの列（オンセット包絡）。
 * @param {number} lag ずらすフレーム数。
 * @returns {number} 自己相関の値。
 */
function autocorrelation(envelope, lag) {
  let productSum = 0;
  const overlapLength = envelope.length - lag;
  for (let position = 0; position < overlapLength; position++) {
    productSum += envelope[position] * envelope[position + lag];
  }
  return productSum / overlapLength;
}

/**
 * サンプル列の二乗平均平方根（RMS、音の大きさの目安）を求めます。
 * @param {Float32Array|number[]} samples サンプル列。
 * @returns {number} RMS。
 */
function rootMeanSquare(samples) {
  let squaredSampleSum = 0;
  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex++) {
    squaredSampleSum += samples[sampleIndex] * samples[sampleIndex];
  }
  return Math.sqrt(squaredSampleSum / samples.length);
}

export {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeBpm,
  averagedAutocorrelation,
  estimateBpm,
  octaveOfAlternation,
  octaveOfSteadyBeat,
  pcmFromBuffer,
  refineLag,
  requiredPeriodicity,
  strongestPeriodicity,
  supportedBeatLag,
  threeToTwoAlternative,
  wholeAutocorrelation,
};
