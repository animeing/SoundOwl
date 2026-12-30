[![Docker Image CI](https://github.com/animeing/SoundOwl/actions/workflows/docker-image.yml/badge.svg)](https://github.com/animeing/SoundOwl/actions/workflows/docker-image.yml)
[![NodeJS with Webpack](https://github.com/animeing/SoundOwl/actions/workflows/webpack.yml/badge.svg)](https://github.com/animeing/SoundOwl/actions/workflows/webpack.yml)
[![MariaDB Initial SQL Test](https://github.com/animeing/SoundOwl/actions/workflows/mariadb.yml/badge.svg)](https://github.com/animeing/SoundOwl/actions/workflows/mariadb.yml)

# SoundOwl

SoundOwl は、ローカルまたは家庭内ネットワーク上に保存している音楽ファイルをブラウザで再生するための音楽プレイヤーです。  
同じ Intranet 内にある PC や端末で、ブラウザから音楽ライブラリを検索・再生できます。

現在のバックエンドは Node.js で動作します。API の URL は拡張子なし（例: `/api/get_setting`）です。旧 PHP 版の `.php` 付きの URL も、古いフロントやブックマークのために同じ API として受け付けます。

## スクリーンショット

<img alt="トップページ" src="https://user-images.githubusercontent.com/24301121/173390637-f2cb09ec-3588-4943-9abd-64256442e158.png" width="19%"> <img alt="検索画面" src="https://user-images.githubusercontent.com/24301121/173392022-02f34678-ad28-4fae-b7dc-098f83d7c15b.png" width="19%"> <img alt="アルバム一覧" src="https://user-images.githubusercontent.com/24301121/173392861-7d53059d-614f-4458-9098-c86403d08dd2.png" width="19%"> <img alt="visualizer" src="https://user-images.githubusercontent.com/24301121/173393214-5dcf1221-54b7-4786-baba-1723e751e005.png" width="19%"> <img alt="歌詞表示" src="https://user-images.githubusercontent.com/24301121/173393548-9b1102eb-3548-4f19-8da6-a38d4633e89e.png" width="19%">

## 動作環境

- Node.js 26 系を想定
- MariaDB
- Redis
- ffmpeg / ffprobe
- Docker Compose

## Docker で起動

```bash
git clone https://github.com/animeing/SoundOwl.git
cd SoundOwl
chmod 755 make.sh
./make.sh
```

`make.sh` は音楽ディレクトリを確認し、`.env` と初期設定ファイルを作成して、必要な Docker サービスを起動します。SMB 共有を指定した場合は `/mnt/music` へマウントします。パスワードの平文保存を避けるため、`/etc/fstab` への自動登録は行いません。

主なサービスは次の通りです。

- `frontend`: ブラウザから利用するフロントエンド
- `backend`: API、音声・画像配信、WebSocket 通知を担当する Node.js バックエンド
- `db`: MariaDB
- `redis`: 登録処理や解析処理の待ち行列

起動後のアクセス先は次の通りです。

- フロントエンド: `http://<server-ip>/`
- Backend API: `http://<server-ip>:3000/`
- WebSocket: `ws://<server-ip>:8080/`

Backend API と WebSocket は、ブラウザから届いた要求のうち、API と同じホスト名（ポート違いは可）のページからの要求だけを処理します。フロントエンドとバックエンドを別のホスト名や別のサーバーで動かす場合は、次のどちらかでフロントエンドの URL を許可してください。

- `.env` に `CORS_ALLOW_ORIGINS=*,http://soundowl.lan` のように書き、バックエンドを起動し直す（`*` は同じホスト名のページを許可する指定です。`make.sh` を再実行しても残ります）
- バックエンドを再起動せずに足す場合は、設定画面の「Allowed Origins」で送信元を追加して「UPDATE ALLOWED ORIGINS」を押す（今の一覧の確認もここでできます。画面を開いているページ自身の送信元を外す保存の前には確認が出ます）。最初の1回など許可済みのページが無い場合は、Origin を付けない要求（`curl` など）から `/api/update_allowed_origins` へ `origins[]=http://soundowl.lan` を POST する（送った一覧で置き換わり、`backend-node/config/allowed-origins.json` に保存されます。今の一覧は `/api/allowed_origins` で確認できます）

```bash
curl -X POST http://<server-ip>:3000/api/update_allowed_origins --data-urlencode 'origins[]=http://soundowl.lan'
```

あわせて、Backend API・WebSocket・フロントエンドのサーバーは、要求のあて先の名前（ブラウザのアドレス欄のホスト名）が次のどれかのときだけ処理します。

- IP アドレス、`localhost`、`nas` のようなドットの無い名前
- `.local` `.lan` `.home.arpa` `.internal` `.localhost` `.test` で終わる名前
- `CORS_ALLOW_ORIGINS` と、設定画面や API で追加した送信元に書いたホスト名（フロントエンドのサーバーは環境変数 `CORS_ALLOW_ORIGINS` だけを読みます。Docker Compose では `.env` の値が渡されます）

`soundowl.example.com` のような公開のドメイン名で開く場合は、`.env` に `CORS_ALLOW_ORIGINS=*,http://soundowl.example.com` のように書いて起動し直してください。フロントエンドとバックエンドを別のドメイン名で開く場合は、両方の URL を書きます。
Docker Compose を使わずに起動する場合（`npm start` など）は `.env` が読まれないので、フロントエンドとバックエンドの両方を起動する環境に、環境変数 `CORS_ALLOW_ORIGINS` を同じ値で設定してください。

MariaDB（3306）と Redis（6379）は、サーバー自身からの管理・診断用に `127.0.0.1` だけへ公開します。家庭内の別の端末から直接接続する必要がある場合は、`docker-compose.override.yml` などで公開先を明示的に変更してください。

## 初期設定

1. ブラウザで `http://<server-ip>/` を開きます。
2. 設定画面で BackendServer の接続先を確認し、必要に応じて保存します。
3. 音楽ディレクトリを設定します。
4. Sound Regist を実行して、音楽ファイルを DB に登録します。
5. Loudness normalization を使う場合は、解析処理が完了するまで待ちます。

### DB の接続先

設定画面の DB 欄（IP Address・DB Name・User・Password）には、バックエンドが実際に接続している値が表示されます。

- DB 欄を変えて保存すると、バックエンドは新しい値で接続できることを確かめてから `settings.json` に保存し、実行中のまま新しい DB へ切り替えます。保存した値は再起動後も使われ、Docker で動かしている場合も環境変数（`DB_SERVER` など）より優先されます。接続できない値は保存されず、画面に理由が出ます。曲の登録中は切り替えません。
- DB 欄を保存するまでは、従来どおり環境変数（未指定なら `localhost`・`sound`・`sound`・`sound`）で接続します。`settings.json` の `db_source` が `settings` のときだけ DB 欄の値を使うので、既存の Docker 環境の `settings.json` に残っている値で接続先が変わることはありません。
- Docker を使わずに動かす場合、DB に接続できなくてもバックエンドは起動するので、設定画面またはセットアップ画面で DB 欄を入力して保存します。まだ無い DB はセットアップで作成されます。
- 保存した DB 欄をやめて環境変数に戻す場合は、`settings.json` の `db_source` を消してバックエンドを再起動します。

### 再生履歴の保持期間

再生履歴は1年分だけ残します。1年より古い履歴は、MariaDB のイベント `delete_expired_play_history_event` が毎日 3 時に消します（再生回数は消えません）。

- Docker Compose では DB のイベントスケジューラを ON にしています。Docker を使わない場合は、MariaDB の設定で `event_scheduler=ON` にしてください。
- イベントは、セットアップ（Docker の初期化またはセットアップ画面）とバックエンドの起動時に自動で作られます。既に使っている DB でも、新しい版のバックエンドを起動すればイベントが作られ、コマンドを流す必要はありません。イベントの定義を変えた版に更新したときも、起動時に入れ替わります。イベントを手で止めても（`ALTER EVENT ... DISABLE`）、バックエンドの起動時に有効に戻ります。
- イベントを作れないときやスケジューラが OFF のときも、再生・登録はそのまま使えます（古い履歴が消えないだけです）。バックエンドのログに理由が出ます。作れなかったときは、どの文で止まったかと、それより前に入れ替わった文がログに出ます。
  - DB のユーザーにイベントを作る権限が無い: `EVENT`・`CREATE ROUTINE`・`ALTER ROUTINE` の権限を付けて、バックエンドを再起動します（Docker Compose の既定の設定では不要です）。
  - スケジューラが OFF: MariaDB の設定で `event_scheduler=ON` にします。サーバー全体の設定なので、バックエンドからは変えません。

### 次に再生した曲の記録

曲を最後まで再生した後、続けて最後まで再生した曲を記録します。`/api/next_sounds?SoundHash=<曲の hash>` で、その曲の後に再生した曲を回数の多い順に20曲まで取り出せます（各曲の `next_play_count` が回数）。

- 「続けて再生した」は、前の曲の再生が終わった後に最初に選んだ曲（自動で次に進んだ曲、前へ・次へや一覧で選んだ曲）です。その曲を途中で替えたり飛ばしたりすると数えません（再生回数と同じく、最後まで再生した曲だけを数えます）。同じ曲の繰り返しも数えません。
- 前の曲は画面ごとに覚えるので、別の端末やタブの再生とは混ざりません。画面を開き直すと、その前に終えた曲とのつながりは残りません。
- 記録は再生履歴に入るので、再生履歴と同じく1年で消えます。既に使っている DB には、バックエンドの起動時に列と索引が足されます。足せなかったときも再生の記録は今までどおり続き、次に再生した曲だけが記録されません（理由はバックエンドのログに出ます）。

## 開発

バックエンドのテストとフロントエンドのビルドは次のコマンドで確認できます。

```bash
npm install --prefix backend-node
npm test --prefix backend-node
npm ci --prefix frontend
npm run build --prefix frontend
```

`npm run build` は配布用の production モードでビルドします。デバッグしやすい development モードのビルドが必要な場合は `npm run build:dev --prefix frontend` を使ってください。

バックエンドの詳細は [backend-node/README.md](backend-node/README.md) を参照してください。  
API 互換性や移行確認の観点は [docs/backend-migration-readiness-evidence.md](docs/backend-migration-readiness-evidence.md) と [docs/backend-c0-contract.md](docs/backend-c0-contract.md) にまとめています。

## 機能

### Equalizer

8Hz から 24kHz までの範囲を調整して、好みの音量バランスに設定できます。  
Preset で Flat を選ぶことで、機能を OFF にできます。

![Equalizer](https://github.com/animeing/SoundOwl/assets/24301121/ef815eb8-92de-4325-9c69-b32bfe578625)

### Visualizer

Visualizer を使って、音楽を視覚的にも楽しめます。

![Visualizer](https://github.com/animeing/SoundOwl/assets/24301121/0c77fcb6-a252-424b-b5f3-ec8a7efb9cf4)

### SoundSculpt

再生中の音源を動的に解析し、目立たせたい音域を自動的に調整します。  
`Setting -> Effect -> SoundSculpt` のチェックを外すことで、機能を OFF にできます。

### Loudness Normalization

音楽ファイルごとの音量差を解析し、音源ごとの音量差を抑えて再生しやすくします。  
`Setting -> Effect -> Loudness normalization` のチェックを外すことで、機能を OFF にできます。

この機能は登録処理の Step2 で解析されます。`Analysis/Sound Count` の `Analysis` が `Sound Count` と一致していない場合は、まだ解析が終わっていない音源が残っている可能性があります。

![Loudness normalization](https://github.com/animeing/SoundOwl/assets/24301121/b66d1122-5f4b-438e-8262-607ef6946eda)

### Impulse Response Effect

Impulse Response Effect は、インパルス応答データを使用して、ホールや部屋などの空間的な響きを再現する機能です。  
ユーザーはインパルス応答ファイルをアップロードし、任意の音響効果を適用できます。

![Impulse Response Effect](https://github.com/user-attachments/assets/f61fa469-40d6-4e5f-86b0-e1826513878a)

主な操作は次の通りです。

- アップロード: インパルス応答ファイルを選択してアップロードします。
- 削除: 登録済みのインパルス応答ファイルを削除します。
- データ適用: アップロード済みのデータを選択して、再生音に適用します。

### 幅広い音源ファイルに対応

mp3、m4a、wav、ogg、flac などの音源ファイルに対応しています。  
ブラウザが直接再生できない形式でも、必要に応じて再生しやすい形式へ変換して配信します。

変換したデータは一定数を超えると古いものから順に削除されます。変換結果を永続的な音源ファイルとして保存することは想定していないため、サーバ容量を無制限に圧迫しない構成です。
