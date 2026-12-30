/**
 * 曲の再生を終えた後に、続けて再生した曲を覚える。
 *
 * 再生を終えた曲（前の曲）の後に最初に差し替えた曲だけを「続けて再生した曲」とし、
 * その曲も最後まで再生した時に、前の曲を再生の記録へ添える。
 * 途中で別の曲に替えた・飛ばした曲は数えない（再生回数と同じく、最後まで再生した曲だけを数える）。
 * 同じ曲の繰り返し（1曲の繰り返し再生を含む）も数えない。
 * 前の曲は画面の中だけで覚えるため、別の端末やタブの再生とは混ざらず、画面を開き直すと忘れる。
 */
export class NextPlayRecord {
  /**
   * 最後に再生を終え、まだ次の曲に差し替えていない曲の hash。
   * @type {string|null}
   */
  #endedSoundHash = null;

  /**
   * 前の曲の後に最初に差し替えた曲と、その前の曲。
   * @type {{soundHash:string, previousSoundHash:string}|null}
   */
  #following = null;

  /**
   * 曲を差し替えた（再生する曲を Audio に入れた）ことを知らせる。
   * 同じ曲を入れ直しただけなら、前の曲とのつながりはそのまま残す。
   * @param {string} soundHash 差し替えた曲の hash。
   */
  clipDeployed(soundHash) {
    if (this.#endedSoundHash !== null) {
      this.#following = { soundHash, previousSoundHash: this.#endedSoundHash };
      this.#endedSoundHash = null;
      return;
    }
    if (this.#following?.soundHash !== soundHash) {
      this.#following = null;
    }
  }

  /**
   * 曲を最後まで再生したことを知らせ、再生の記録へ添える前の曲を返す。
   * この曲は、次に差し替える曲の前の曲になる。
   * @param {string} soundHash 最後まで再生した曲の hash。
   * @returns {string|null} 前の曲の hash。続けて再生したのでなければ、または同じ曲の繰り返しなら null。
   */
  played(soundHash) {
    const previousSoundHash = this.#following?.soundHash === soundHash ? this.#following.previousSoundHash : null;
    this.#following = null;
    this.#endedSoundHash = soundHash;
    return previousSoundHash === soundHash ? null : previousSoundHash;
  }
}
