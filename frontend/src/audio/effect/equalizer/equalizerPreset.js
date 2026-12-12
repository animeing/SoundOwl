/**
 * Equalizer のプリセット選択と Manual 設定の保持に使う純粋関数です。
 * 画面（SettingEqualizerComponent）から切り離し、Web Audio を使わずに単体テストできるようにします。
 */

export const MANUAL_PRESET_NAME = 'Manual';
export const EQUALIZER_PRESET_STORAGE_KEY = 'equalizerPreset';

const copyGains = gains => gains.map(({ hz, gain }) => ({ hz, gain }));

/**
 * プリセットの帯域を、イコライザーが実際に持つ帯域へ合わせます。
 * プリセットに無い帯域は 0dB、イコライザーに無い帯域は捨てます。
 * @param {Array<{hz:number,gain:number}>} presetBands プリセットの帯域と増減量。
 * @param {Array<{hz:number}>} equalizerBands イコライザーの帯域。並び順を保ちます。
 * @returns {Array<{hz:number,gain:number}>} イコライザーの帯域順の増減量。
 */
export function presetGainsForBands(presetBands, equalizerBands) {
  const gainByHz = new Map();
  for (const band of Array.isArray(presetBands) ? presetBands : []) {
    const hz = Number(band?.hz);
    const gain = Number(band?.gain);
    if (Number.isFinite(hz) && Number.isFinite(gain)) {
      gainByHz.set(hz, gain);
    }
  }
  return equalizerBands.map(({ hz }) => ({ hz, gain: gainByHz.get(hz) ?? 0 }));
}

/**
 * 保存されたプリセット選択状態を読み、壊れていれば既定値に戻します。
 * 保存が無い場合は、今のイコライザー設定を Manual として扱います（従来の表示と同じ）。
 * @param {string|null} storedValue localStorage の文字列。
 * @param {Array<{hz:number,gain:number}>} currentGains 現在イコライザーに適用されている増減量。
 * @returns {{selected:string,manual:Array<{hz:number,gain:number}>}} 選択中のプリセット名と Manual の増減量。
 */
export function parsePresetState(storedValue, currentGains) {
  const fallback = { selected: MANUAL_PRESET_NAME, manual: copyGains(currentGains) };
  if (typeof storedValue !== 'string' || storedValue === '') {
    return fallback;
  }
  let parsed;
  try {
    parsed = JSON.parse(storedValue);
  } catch {
    return fallback;
  }
  const selected = typeof parsed?.selected === 'string' && parsed.selected !== '' ? parsed.selected : MANUAL_PRESET_NAME;
  const manual = Array.isArray(parsed?.manual) && parsed.manual.length > 0
    ? presetGainsForBands(parsed.manual, currentGains)
    : copyGains(currentGains);
  return { selected, manual };
}

/**
 * プリセット選択状態を保存用の文字列にします。
 * @param {string} selected 選択中のプリセット名。
 * @param {Array<{hz:number,gain:number}>} manual Manual の増減量。
 * @returns {string} localStorage に保存する JSON 文字列。
 */
export function serializePresetState(selected, manual) {
  return JSON.stringify({ selected, manual: copyGains(manual) });
}

/**
 * 選択されたプリセット名から、適用する増減量を決めます。
 * Manual は保持している Manual の値、存在しない名前は null（何も変えない）を返します。
 * @param {string} name 選択されたプリセット名。
 * @param {Record<string, Array<{hz:number,gain:number}>>} presets サーバーから取得したプリセット。
 * @param {Array<{hz:number,gain:number}>} manual Manual の増減量。
 * @param {Array<{hz:number}>} equalizerBands イコライザーの帯域。
 * @returns {Array<{hz:number,gain:number}>|null} 適用する増減量。
 */
export function gainsForSelection(name, presets, manual, equalizerBands) {
  if (name === MANUAL_PRESET_NAME) {
    return presetGainsForBands(manual, equalizerBands);
  }
  if (!presets || !Object.hasOwn(presets, name)) {
    return null;
  }
  return presetGainsForBands(presets[name], equalizerBands);
}

/**
 * プリセット一覧の表示名を作ります。Manual は末尾に1つだけ置きます。
 * @param {Record<string, unknown>} presets サーバーから取得したプリセット。
 * @returns {string[]} 選択肢の名前。
 */
export function presetNamesWithManual(presets) {
  return [...Object.keys(presets || {}).filter(name => name !== MANUAL_PRESET_NAME), MANUAL_PRESET_NAME];
}

/**
 * スライダーの valueSet が利用者の操作による値の変更かを判定します。
 * sw-h-progress は表示時やプリセット選択で slider-value を書き換えた時にも valueSet を出すため、
 * 画面が持つ値と同じ値の通知はプログラムからの反映として扱い、Manual への切り替えや保存をしません。
 * @param {number} currentGain 画面が持っている帯域の値。
 * @param {number} sliderValue valueSet を出したスライダーの値。
 * @returns {boolean} 値が変わっていれば true。
 */
export function isGainEdited(currentGain, sliderValue) {
  const next = Number(sliderValue);
  if (!Number.isFinite(next)) {
    return false;
  }
  return Math.abs(Number(currentGain) - next) > 1e-9;
}
