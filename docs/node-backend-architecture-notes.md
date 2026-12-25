# Node.js 設計メモ

この文書は SoundOwl の Node.js バックエンドについて記載します。

API の URL は拡張子なし（例: `/api/get_setting`）です。旧 PHP 版の名残の `.php` 付きの URL も、古いフロントやブックマークのために同じ API として受け付けます。

MySQL 接続は retry 付きで確認し、lock は Node.js process 内で管理します。
