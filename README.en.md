# GuangyaTools for Guangya Drive

[简体中文](README.md) · **English** · [日本語](README.ja.md)

Rename files in bulk, move files out of nested folders, and preview videos right in the Guangya Drive file list. This userscript adds a toolbar above the list.

**[Install on Greasy Fork](https://greasyfork.org/en/scripts/590593)** · [Install from GitHub](https://raw.githubusercontent.com/Serendipity404/GuangyaTools/master/release/guangya-tools.user.js) · [Source code](https://github.com/Serendipity404/GuangyaTools/tree/master) · [Report an issue](https://github.com/Serendipity404/GuangyaTools/issues)

**Preview a batch rename before applying it.** Replace `素材` with `青海` and add the prefix `2026_` to turn `素材_日出.mp4` into `2026_青海_日出.mp4`.

![The preview updates three filenames as you enter a replacement and a prefix, keeping the .mp4 extensions](docs/images/batch-rename.gif)

## Quick start

1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/) in your browser.
2. Choose one installation link above and confirm in the userscript manager. Installation and updates require access to `raw.githubusercontent.com` to download the video decoder.
3. Sign in to [Guangya Drive](https://www.guangyapan.com/#/home/all) and reload the file list. In narrow windows, look for the toolbar in the lower right corner.

**Want video previews?** Open **更多** (More) → **视频缩略图** (Video thumbnails). Previews are off by default. Your choice persists across reloads. The trash keeps Guangya’s original file icons.

## Using the toolbar

The interface is in Chinese. The middle column shows the labels you’ll see on screen.

| Task | Where to click | What happens |
| --- | --- | --- |
| Add links or torrents | 快捷云添 | Paste one link per line. After submitting, choose **继续添加** to keep the same destination for the next batch. |
| Rename in bulk | 批量重命名 | Replace text, use regular expressions, add prefixes or suffixes, or number items. With nothing selected, the preview includes only files and folders directly inside the current folder. Extensions are preserved by default. The preview shows 50 items per page. **Confirming applies changes across all pages.** |
| Clean up files | 更多 → 清理文件 | Scan by extension, type, name, or size. Review and select the matches to move to the trash. |
| Flatten folders | 更多 → 解散子目录 | Preview moves into each selected folder or into the current folder. Name conflicts are skipped by default. |
| Preview videos | 更多 → 视频缩略图 | Show up to five frames per video. Click a cropped thumbnail to view the full frame and use the arrow keys to browse. |
| Play a video | 播放 ▾ | Choose Master (current or new tab), Guangya’s player, or PotPlayer, then click a video title in the list or a card in the grid. |

> [!IMPORTANT]
> Check the destination before flattening folders. With no selection, the tool processes subfolders of the current folder.
>
> Canceling stops new submissions, but tasks already accepted by the server may still finish.

## Video and privacy

- **Thumbnails** use a compatible stream from Guangya when available. The browser usually handles MP4, MOV, MKV, and WebM. HLS can be read by segment. The bundled FFmpeg decoder handles AVI, FLV, WMV, RM, and RMVB locally. You don’t need to install FFmpeg separately.
- **Missing frames?** Select **重试缺失画面** to retry. Results depend on the index, codec, device, and read budget. Each extended-format job has a limit of 32 media requests and a 16 MiB read budget. Thumbnails are cached in the browser’s IndexedDB.
- **PotPlayer** requires Chrome or Edge on Windows and a registered `potplayer:` protocol handler. If playback fails, try a different quality or choose **重新获取地址并播放** to request a fresh URL. Keep signed playback URLs private.
- **Account and files** use your current Guangya session. The script never empties the trash or permanently deletes files. If a connection drops during a change, refresh the list and check the result before retrying.

## Build from source

The full project is on **`master`**. Only developers need Node.js and npm. Use Node.js 22.x from 22.22.2, 24.x from 24.15.0, or 26 and newer.

```bash
git clone --branch master https://github.com/Serendipity404/GuangyaTools.git
cd GuangyaTools
npm ci
npm test
npm run build
npm run build:greasyfork
```

| Output | When to use it |
| --- | --- |
| `dist/guangya-tools.user.js` | Standalone build with the decoder embedded. Use it if the script manager can’t download the decoder from GitHub. |
| `dist/greasyfork/guangya-tools.user.js` | Greasy Fork build with a pinned `@resource`, SHA-256 verification, and a build-time length check. |

Further reading in Chinese · [Usage and development](https://github.com/Serendipity404/GuangyaTools/blob/master/docs/guide.zh-CN.md) · [Decoder build](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/README.md) · [Benchmarks](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-benchmark/README.md)

## License

The toolbox uses the [MIT License](https://github.com/Serendipity404/GuangyaTools/blob/master/LICENSE). The FFmpeg decoder is licensed under [LGPL-2.1-or-later](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/COPYING.LGPLv2.1).
