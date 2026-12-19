# GuangyaTools · 光鸭网盘ツールボックス

[简体中文](README.md) · [English](README.en.md) · **日本語**

光鸭网盘のウェブ版で、ファイル名の一括変更、サブフォルダー内のファイルの移動、動画のプレビューができるユーザースクリプトです。ファイル一覧の上にツールバーが表示されます。

**[Greasy Fork からインストール](https://greasyfork.org/ja/scripts/590593)** · [GitHub からインストール](https://raw.githubusercontent.com/Serendipity404/GuangyaTools/master/release/guangya-tools.user.js) · [ソースコード](https://github.com/Serendipity404/GuangyaTools/tree/master) · [不具合を報告](https://github.com/Serendipity404/GuangyaTools/issues)

**一括変更の前に、新しいファイル名を確認できます。** 「素材」を「青海」に置き換え、先頭に `2026_` を付けると、`素材_日出.mp4` は `2026_青海_日出.mp4` になります。

![置換ルールと接頭辞を入力すると、拡張子 .mp4 を残したまま右側のプレビューが更新されます](docs/images/batch-rename.gif)

## はじめに

1. ブラウザーに [Tampermonkey](https://www.tampermonkey.net/) または [Violentmonkey](https://violentmonkey.github.io/) をインストールします。
2. 上のインストール先をどちらか一つ選び、スクリプト管理画面でインストールを確定します。インストール時と更新時には、動画デコーダーの取得に `raw.githubusercontent.com` への接続が必要です。
3. [光鸭网盘](https://www.guangyapan.com/#/home/all) にログインし、ファイル一覧を再読み込みします。ウィンドウの幅が狭い場合、ツールバーは画面右下に表示されます。

**動画のサムネイルを表示するには**、「更多」（その他）→「视频缩略图」（動画サムネイル）をオンにします。初期設定はオフで、次回からは前回の設定が引き継がれます。ごみ箱では光鸭网盘の標準アイコンのみが表示されます。

## ツールバーの使い方

操作画面は中国語です。下の表の中央列には、画面に表示されるボタン名を記載しています。

| 目的 | ボタン名 | 使い方 |
| --- | --- | --- |
| リンクやトレントを追加 | 快捷云添 | リンクは 1 行に 1 件ずつ貼り付けます。送信後に「继续添加」を選ぶと、同じ保存先に続けて追加できます。 |
| 名前を一括変更 | 批量重命名 | 文字列や正規表現による置換、接頭辞・接尾辞の追加、連番に対応。未選択の場合は現在のフォルダー直下が対象です。初期設定では拡張子を維持します。プレビューは 1 ページ 50 件で、確定すると**全ページ**に適用されます。 |
| 不要なファイルを整理 | 更多 → 清理文件 | 拡張子、種類、名前、サイズで検索し、結果を確認して選択した項目をごみ箱に移します。 |
| フォルダーの階層を減らす | 更多 → 解散子目录 | 選択した各フォルダーにまとめるか、現在のフォルダーに集めるかを選び、移動先をプレビューで確認します。同名の項目は初期設定ではスキップします。 |
| 動画をプレビュー | 更多 → 视频缩略图 | 動画ごとに最大 5 枚を表示します。一覧では枠に合わせて切り抜き、クリックすると画像全体を表示します。左右の矢印キーで切り替えられます。 |
| 動画を再生 | 播放 ▾ | Master（現在のタブまたは新しいタブ）、標準プレーヤー、PotPlayer から選び、一覧の動画タイトルかグリッドの動画カードをクリックします。 |

> [!IMPORTANT]
> 「解散子目录」を実行する前に移動先を確認してください。フォルダーを選択していない場合は、現在のフォルダー内のサブフォルダーが対象になります。
>
> キャンセルしても、サーバーが受け付けた処理は完了する場合があります。

## 動画とプライバシー

- **サムネイル生成**では、光鸭网盘が提供する再生可能な映像を優先します。通常、MP4、MOV、MKV、WebM はブラウザーで処理し、HLS はセグメント単位で読み込めます。AVI、FLV、WMV、RM、RMVB は付属の FFmpeg でローカル処理できます。FFmpeg の別途インストールは不要です。
- **一部の画像しか表示されない場合**は「重试缺失画面」で再試行できます。結果はインデックス、コーデック、端末の対応状況、読み込み上限によって変わります。拡張形式の処理は 1 回につき最大 32 リクエスト、読み込み量の目安は上限 16 MiB です。サムネイルはブラウザーの IndexedDB に保存されます。
- **PotPlayer** を使うには、Windows 版 Chrome または Edge と、`potplayer:` プロトコルの登録が必要です。再生できない場合は画質を変更するか、「重新获取地址并播放」で URL を再取得してください。署名付き URL は公開しないでください。
- **アカウントとファイル**の操作には光鸭网盘の現在のログインセッションを使用します。スクリプトがごみ箱を空にしたり、ファイルを完全に削除したりすることはありません。操作中に通信が切れた場合は、再試行の前に一覧を更新して結果を確認してください。

## ソースからビルドする

プロジェクト一式は **`master` ブランチ**にあります。通常のインストールには Node.js は不要です。開発には Node.js 22.x（22.22.2 以降）、24.x（24.15.0 以降）、または 26 以降と npm を使用してください。

```bash
git clone --branch master https://github.com/Serendipity404/GuangyaTools.git
cd GuangyaTools
npm ci
npm test
npm run build
npm run build:greasyfork
```

| 出力ファイル | 用途 |
| --- | --- |
| `dist/guangya-tools.user.js` | デコーダー内蔵版。スクリプト管理ツールから GitHub 上のデコーダーを取得できない環境で使えます。 |
| `dist/greasyfork/guangya-tools.user.js` | Greasy Fork 同期用。`@resource` の取得先を特定のコミットに固定し、SHA-256 で検証します。ビルド時に文字数も確認します。 |

関連資料（中国語） · [操作と開発の詳細](https://github.com/Serendipity404/GuangyaTools/blob/master/docs/guide.zh-CN.md) · [デコーダーのビルド](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/README.md) · [性能テスト](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-benchmark/README.md)

## ライセンス

ツールボックスのコードには [MIT ライセンス](https://github.com/Serendipity404/GuangyaTools/blob/master/LICENSE)、FFmpeg デコーダーには [LGPL-2.1-or-later](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/COPYING.LGPLv2.1) が適用されます。
