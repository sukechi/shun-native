# シュン転送 Windows常駐版（shun-native）

デスクトップアイコンへのドラッグ＆ドロップとフォルダ同期で、編集PC⇔作業PCの素材受け渡しを「ブラウザを開かない」形にする Windows 常駐アプリ（Tauri 2）。

ブラウザ版（PWA）とは同じ転送プロトコル（MQTT部屋シグナリング、WebRTCデータチャネル、meta/chunk/done/ack、SHA-256照合）で相互運用できます。iPhoneはブラウザ版のまま使います。

## Phase 1 の範囲

- トレイ常駐（相手のオンライン状態表示、右クリックメニュー）
- デスクトップアイコン／ウィンドウへのドロップ送信（相手オフライン時は送信待ち）
- 保存フォルダへの受信（SHA-256照合、トースト通知、受信確認設定）
- 初回ペアリング（コード＋照合コード確認）後の自動再接続
- iPhone（ブラウザ版）との一時接続（QR／部屋コード）
- ログイン時自動起動（切替可）

フォルダ同期の常駐化は Phase 2（`docs/PHASE2-handoff.md`）。

## 構成

- `src/` フロントエンド（静的HTML/JS）。`protocol.js` はブラウザ版から抽出した共有プロトコル、`signaling.js` は部屋シグナリング＋ペアリング在席、`transfer.js` は転送エンジン、`bridge.js` はRust橋渡し、`app.js` は画面制御
- `src-tauri/` Rust側。ファイルI/O（ストリーミング読み書き＋SHA-256）、設定保存、トレイ、単一インスタンス（アイコンドロップの引数転送）、自動起動、通知
- `tests/` Linuxで実行できるプロトコル単体テストとブラウザ版相互運用シミュレーション
- `.github/workflows/build.yml` windows-latest でNSISインストーラをビルドし、タグ時にGitHub Releasesへ公開

## テスト

```
npm test
```

Rust側の単体テスト（設定・ファイル補助）はCIのWindowsジョブで `cargo test --lib` を実行します。

## ビルド（CI）

タグ `v*` を打つか、Actions の手動実行で、Windowsインストーラ（NSIS）と SHA256SUMS.txt が生成されます。未署名のため、初回実行時は SmartScreen の「詳細情報」→「実行」が必要です。

導入手順は `docs/INSTALL-ja.md` を参照してください。会社PCへの導入はIT承認の確認が先です。
