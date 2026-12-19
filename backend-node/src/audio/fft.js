// 基数2の高速フーリエ変換（FFT）です。曲のテンポ解析（bpm.js）で、短い区間ごとの周波数成分を求めるために使います。
// 外部ライブラリを足さずに済むよう、必要な最小限（長さが2のべき乗の実数・複素数列をその場で変換する）だけを実装しています。

/**
 * 長さが2のべき乗かを確かめ、そのべき（log2）を返します。基数2の FFT は2のべき乗の長さでしか正しく計算できません。
 * @param {number} size FFT の長さ。
 * @returns {number} size = 2^bitCount となる bitCount。
 * @throws {RangeError} size が2以上の2のべき乗でない場合。
 */
function fftBitCount(size) {
  const bitCount = Math.log2(size);
  if (!Number.isInteger(bitCount) || bitCount < 1) {
    throw new RangeError(`FFT size must be a power of two (2 or more): ${size}`);
  }
  return bitCount;
}

/**
 * 各位置の番号をビットの並びで逆順にした番号の表を作ります（8点なら 1=001 → 4=100）。
 * 基数2の FFT は、入力をこの順に並べ替えてから、隣り合う組を順に合成していきます。
 * @param {number} size FFT の長さ（2のべき乗）。
 * @param {number} bitCount size のべき（log2）。
 * @returns {Uint32Array} 位置 position を並べ替えた先の位置。
 */
function bitReversalTable(size, bitCount) {
  const reversedPositions = new Uint32Array(size);
  for (let position = 0; position < size; position++) {
    let reversedPosition = 0;
    for (let bit = 0; bit < bitCount; bit++) {
      reversedPosition = (reversedPosition << 1) | ((position >>> bit) & 1);
    }
    reversedPositions[position] = reversedPosition;
  }
  return reversedPositions;
}

/**
 * 回転因子（単位円を size 等分した点の cos・sin）の表を作ります。変換のたびに三角関数を計算しないよう、一度だけ求めます。
 * @param {number} size FFT の長さ。
 * @returns {{cosine:Float64Array,sine:Float64Array}} 角度 2πk/size（k は 0〜size/2-1）の cos と sin。
 */
function twiddleFactors(size) {
  const halfSize = size / 2;
  const cosine = new Float64Array(halfSize);
  const sine = new Float64Array(halfSize);
  for (let step = 0; step < halfSize; step++) {
    cosine[step] = Math.cos((2 * Math.PI * step) / size);
    sine[step] = Math.sin((2 * Math.PI * step) / size);
  }
  return { cosine, sine };
}

/**
 * 実部・虚部の列を、ビット逆順の表に従ってその場で並べ替えます。
 * @param {Float64Array} real 実部。
 * @param {Float64Array} imaginary 虚部。
 * @param {Uint32Array} reversedPositions bitReversalTable の表。
 */
function reorderByBitReversal(real, imaginary, reversedPositions) {
  for (let position = 0; position < reversedPositions.length; position++) {
    const target = reversedPositions[position];
    // 2つの位置を入れ替えるので、組の片方（target の方が後ろ）の時だけ入れ替え、二重に戻さない。
    if (target > position) {
      [real[position], real[target]] = [real[target], real[position]];
      [imaginary[position], imaginary[target]] = [imaginary[target], imaginary[position]];
    }
  }
}

/**
 * 長さ blockLength のブロック1つで、前半と後半の組を回転因子を掛けて合成します（バタフライ演算）。
 * @param {Float64Array} real 実部。
 * @param {Float64Array} imaginary 虚部。
 * @param {number} blockStart ブロックの先頭位置。
 * @param {number} blockLength ブロックの長さ。
 * @param {{cosine:Float64Array,sine:Float64Array,stride:number}} twiddles 回転因子の表と、このブロック長で表を飛ばし読みする間隔。
 */
function combineBlock(real, imaginary, blockStart, blockLength, { cosine, sine, stride }) {
  const halfLength = blockLength / 2;
  for (let pairOffset = 0; pairOffset < halfLength; pairOffset++) {
    const angleStep = pairOffset * stride;
    const evenPosition = blockStart + pairOffset;
    const oddPosition = evenPosition + halfLength;
    const rotatedReal = real[oddPosition] * cosine[angleStep] + imaginary[oddPosition] * sine[angleStep];
    const rotatedImaginary = imaginary[oddPosition] * cosine[angleStep] - real[oddPosition] * sine[angleStep];
    real[oddPosition] = real[evenPosition] - rotatedReal;
    imaginary[oddPosition] = imaginary[evenPosition] - rotatedImaginary;
    real[evenPosition] += rotatedReal;
    imaginary[evenPosition] += rotatedImaginary;
  }
}

/**
 * 指定長（2のべき乗）の FFT 関数を作ります。並べ替えと回転因子の表は作成時に一度だけ計算します。
 * @param {number} size FFT の長さ。
 * @returns {(real:Float64Array, imaginary:Float64Array)=>void} 長さ size の実部・虚部をその場で周波数成分に変換する関数。
 * @throws {RangeError} size が2以上の2のべき乗でない場合。
 */
function createFft(size) {
  const reversedPositions = bitReversalTable(size, fftBitCount(size));
  const { cosine, sine } = twiddleFactors(size);
  return (real, imaginary) => {
    reorderByBitReversal(real, imaginary, reversedPositions);
    // 長さ2のブロックから始め、合成するたびにブロックの長さを倍にする。
    for (let blockLength = 2; blockLength <= size; blockLength <<= 1) {
      const twiddles = { cosine, sine, stride: size / blockLength };
      for (let blockStart = 0; blockStart < size; blockStart += blockLength) {
        combineBlock(real, imaginary, blockStart, blockLength, twiddles);
      }
    }
  };
}

export { createFft };
