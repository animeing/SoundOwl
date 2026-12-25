# Node.js 移行確認

この文書は SoundOwl の Node.js バックエンドについて記載します。

API の URL は拡張子なし（例: `/api/get_setting`）です。旧 PHP 版の名残の `.php` 付きの URL も、古いフロントやブックマークのために同じ API として受け付けます。

PHP / Composer / vendor に依存しないこと、画像、音声、WebSocket、Redis ワーカーを確認します。
