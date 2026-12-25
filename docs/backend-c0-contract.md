# C0 エビデンス

この文書は SoundOwl の Node.js バックエンドについて記載します。

API の URL は拡張子なし（例: `/api/get_setting`）です。旧 PHP 版の名残の `.php` 付きの URL も、古いフロントやブックマークのために同じ API として受け付けます。

正常系、異常系、境界値を contract test で確認します。
