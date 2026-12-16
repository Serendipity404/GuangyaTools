# 光鸭网盘工具箱 · GuangyaTools

**简体中文** · [English](README.en.md) · [日本語](README.ja.md)

在光鸭网盘网页版批量整理文件、提交云添加任务、预览视频。安装后，常用操作就出现在文件列表上方。

**[在 Greasy Fork 安装](https://greasyfork.org/zh-CN/scripts/590593)** · [从 GitHub 安装](https://raw.githubusercontent.com/Serendipity404/GuangyaTools/master/release/guangya-tools.user.js) · [完整源码](https://github.com/Serendipity404/GuangyaTools/tree/master) · [反馈问题](https://github.com/Serendipity404/GuangyaTools/issues)

## 快速上手

1. 在浏览器安装 [Tampermonkey](https://www.tampermonkey.net/) 或 [Violentmonkey](https://violentmonkey.github.io/)。
2. 任选上方一个安装入口，在脚本管理器中确认安装。安装和更新时需能访问 `raw.githubusercontent.com` 以下载视频解码组件。
3. 登录[光鸭网盘](https://www.guangyapan.com/#/home/all)，刷新文件列表页面。窄窗口下，工具栏位于右下角。

**想先看视频截图？** 打开「更多」→「视频缩略图」。首次安装默认关闭，开启后会记住设置。回收站仅显示网盘原生图标。

## 常用操作

| 想做什么 | 从哪里开始 | 操作范围 |
| --- | --- | --- |
| 添加链接或 BT 种子 | 快捷云添 | 每行粘贴一条链接。提交后点「继续添加」可沿用保存位置。 |
| 批量改名 | 批量重命名 | 支持替换、正则、前后缀和编号。未勾选时读取当前目录的直接子项，默认保留扩展名。 |
| 清理文件 | 更多 → 清理文件 | 按后缀、类型、名称或大小扫描，核对并勾选后移入回收站。 |
| 减少目录层级 | 更多 → 解散子目录 | 先预览。可将文件归入各自选中的目录，或统一移到当前目录。默认跳过重名项。 |
| 查看视频画面 | 更多 → 视频缩略图 | 每个视频最多显示 5 张。列表中等比铺满，点击查看完整画面，用方向键切换。 |
| 直接播放 | 播放 ▾ | 选择光鸭原生播放器或 PotPlayer，然后单击列表中的视频标题或网格卡片。 |

> [!IMPORTANT]
> 重命名预览每页 50 项，确认后会处理所有页。解散子目录时请核对目标位置，未选中文件夹时会处理当前目录下的子目录。取消操作会停止后续提交，服务器已接受的任务可能继续执行。

## 视频与隐私

- **缩略图**优先使用网盘提供的兼容视频流。MP4、MOV、MKV、WebM 通常由浏览器提帧，HLS 可按分片读取。AVI、FLV、WMV、RM/RMVB 可使用内置 FFmpeg 在本地解码，无需安装桌面版 FFmpeg。
- **只有部分画面**时，可点「重试缺失画面」。索引、编码、设备支持和读取预算都会影响结果。扩展格式每次提帧最多请求 32 次，读取预算为 16 MiB。缩略图缓存在浏览器的 IndexedDB 中。
- **PotPlayer** 适用于 Windows 上的 Chrome 或 Edge，需要安装播放器并注册 `potplayer:` 协议。播放失败时可换画质或点「重新获取地址并播放」。临时地址含签名，请勿公开分享。
- **账号与文件**使用当前登录会话访问光鸭接口。工具箱不会清空回收站或永久删除文件。若网络中断导致操作结果不明，请先刷新列表核对，再决定是否重试。

## 从源码构建

完整项目在 **`master` 分支**。普通安装无需 Node.js。开发环境使用 Node.js 22.22.2+（22.x）、24.15.0+（24.x）或 26+，以及 npm。

```bash
git clone --branch master https://github.com/Serendipity404/GuangyaTools.git
cd GuangyaTools
npm ci
npm test
npm run build
npm run build:greasyfork
```

| 产物 | 用途 |
| --- | --- |
| `dist/guangya-tools.user.js` | 内嵌解码器的独立版，适合无法从 GitHub 单独下载组件的环境。 |
| `dist/greasyfork/guangya-tools.user.js` | Greasy Fork 同步版，使用固定版本和 SHA-256 校验的 `@resource`，构建时检查字符上限。 |

[使用与开发详解](https://github.com/Serendipity404/GuangyaTools/blob/master/docs/guide.zh-CN.md) · [解码组件构建](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/README.md) · [性能测试](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-benchmark/README.md)

## 许可证

工具箱代码采用 [MIT](https://github.com/Serendipity404/GuangyaTools/blob/master/LICENSE)，FFmpeg 解码组件采用 [LGPL-2.1-or-later](https://github.com/Serendipity404/GuangyaTools/blob/master/tools/video-decoder/COPYING.LGPLv2.1)。
