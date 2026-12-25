import { ApiClientClass } from './apiClient/ApiClientClass';
import { BASE } from '../utilization/path';

// 設定画面で Backend Server を変えた後も、変えた先のバックエンドへ送るよう、送るたびに今の BASE.API を使う
// （共通の axios は作ったときの BASE.API を持ち続けるため）。

/** バックエンドが受け付ける送信元（環境変数の一覧と、画面や API から追加した一覧）を読む。 */
export class AllowedOriginsAction {
  execute() {
    return new ApiClientClass('allowed_origins', 'get', { baseURL: BASE.API }).execute();
  }
}

/** 追加の送信元を、送った一覧で置き換えて保存する。空の一覧なら追加分をすべて消す。 */
export class UpdateAllowedOriginsAction {
  /**
   * @param {string[]} origins 保存する送信元。
   */
  execute(origins) {
    const form = new URLSearchParams();
    origins.forEach((origin) => form.append('origins[]', origin));
    return new ApiClientClass('update_allowed_origins', 'post', { baseURL: BASE.API }).execute(form);
  }
}
