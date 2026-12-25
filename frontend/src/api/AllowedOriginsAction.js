import { ApiClientClass } from './apiClient/ApiClientClass';

/** バックエンドが受け付ける送信元（環境変数の一覧と、画面や API から追加した一覧）を読む。 */
export class AllowedOriginsAction {
  execute() {
    return new ApiClientClass('allowed_origins').execute();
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
    return new ApiClientClass('update_allowed_origins', 'post').execute(form);
  }
}
