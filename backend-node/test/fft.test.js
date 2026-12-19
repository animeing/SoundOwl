import assert from 'node:assert/strict';
import { createFft } from '../src/audio/fft.js';

/** 定義どおりに1つずつ足し合わせる離散フーリエ変換。FFT の結果と比べる基準にする。 */
function naiveDft(inputReal, inputImaginary) {
  const size = inputReal.length;
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  for (let frequency = 0; frequency < size; frequency++) {
    for (let position = 0; position < size; position++) {
      const angle = (-2 * Math.PI * frequency * position) / size;
      real[frequency] += inputReal[position] * Math.cos(angle) - inputImaginary[position] * Math.sin(angle);
      imaginary[frequency] += inputReal[position] * Math.sin(angle) + inputImaginary[position] * Math.cos(angle);
    }
  }
  return { real, imaginary };
}

test('createFft: 長さ 2・16・1024 の入力 → 定義どおりの離散フーリエ変換と 1e-9 以内で一致する', () => {
  for (const size of [2, 16, 1024]) {
    const inputReal = Float64Array.from({ length: size }, (_, position) => Math.sin(position * 1.3) + (position % 3) * 0.25);
    const inputImaginary = Float64Array.from({ length: size }, (_, position) => Math.cos(position * 0.7) * 0.5);
    const expected = naiveDft(inputReal, inputImaginary);
    const real = Float64Array.from(inputReal);
    const imaginary = Float64Array.from(inputImaginary);
    createFft(size)(real, imaginary);
    for (let frequency = 0; frequency < size; frequency++) {
      assert.ok(Math.abs(real[frequency] - expected.real[frequency]) < 1e-9, `size ${size} real[${frequency}]`);
      assert.ok(Math.abs(imaginary[frequency] - expected.imaginary[frequency]) < 1e-9, `size ${size} imaginary[${frequency}]`);
    }
  }
});

test('createFft: 2のべき乗でない長さ（1000）や 2 未満の長さ（1・0）→ RangeError で作らない', () => {
  for (const size of [1000, 1, 0]) {
    assert.throws(() => createFft(size), RangeError, `size ${size}`);
  }
});
