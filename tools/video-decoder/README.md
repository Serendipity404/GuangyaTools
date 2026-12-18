# 浏览器视频解码组件

`src/assets/video-decoder.wasm.gz` 包含 FFmpeg 7.1.1 的部分库和本目录的 `decoder.c`。FFmpeg 原始源码见 [上游发布包](https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.xz)。编译时关闭网络、命令行工具、线程、动态探测和非必要解码器。`build.sh` 列出了所有构建选项、依赖来源和归档 SHA-256。未修改 FFmpeg 源文件。

## 重新构建与替换

普通 `npm run build` 使用已提交的压缩组件。需要更换解码器时，在 Linux 上准备 Node.js、bash、curl、make、tar、xz、gzip、dpkg-deb 和 LLVM/Clang/lld 21。构建脚本下载并校验 [Binaryen 123](https://github.com/WebAssembly/binaryen/releases/tag/version_123) 的 npm 包，仅在构建阶段用 `wasm-opt` 添加 Asyncify 并优化模块大小。验证环境为 Ubuntu 的 21.1.8，标准头文件位于 `/usr/lib/llvm-21/lib/clang/21/include`。

```sh
npm run build:decoder
sha256sum src/assets/video-decoder.wasm.gz
gzip -dc src/assets/video-decoder.wasm.gz | sha256sum
npm run build
```

构建脚本将源码和 WASI 工具链解压到临时目录，不会安装系统软件。可将 `DECODER_CACHE` 设为含 `ff.tar.xz`、`wasi.deb`、`rt.deb`、`binaryen.tgz` 的绝对目录，缓存文件同样检查 SHA-256。更换 FFmpeg 版本或修改 `decoder.c` 后，核对源码和产物，分别更新 `vite.config.ts` 中压缩文件和 `src/services/softwareVideoDecoder.ts` 中未压缩模块的 SHA-256。重新构建用户脚本并导入即可使用自定义组件。

## 调用方式与测试

`src/services/legacyVideo.worker.js` 优先使用 WebAssembly JSPI 暂停 FFmpeg 的 AVIO 读取。旧内核缺少 `Suspending` 或 `promising` 时，Worker 从同一模块分配 256 KiB 的 Asyncify 栈，按顺序暂停和恢复 `openVideo`、`seekKey`、`decode`。两条路径都只向主线程请求限定范围内的数据块，取消时终止整个实例。FFmpeg 的 MOV/MP4、Matroska/WebM、AVI、FLV、ASF、RealMedia、MPEG-PS 解封装器负责索引和视频包定位，包含 AVI 的 idx1 与 OpenDML 路径。混合模式对 H.264 AVI/FLV，先把关键帧和 AVC 配置传给 WebCodecs，失败后使用同一实例的软件解码器。视频地址不发给 Worker。软件模式还包含 HEVC、VP8/VP9 和 MPEG-1/2 视频解码器。MPEG-PS 需要同时启用 `mpegps` 和 `mpegvideo` 解封装器，后者用于探测包内的视频编码。运行 `tools/video-benchmark/samples.sh` 生成样本后，可用 `node tools/video-benchmark/run.mjs <样本目录> indexed,cache mpeg1.mpg,mpeg2.mpeg 1` 检查五张图的内容去重和重访请求数。HLS 不进入本组件。

本地验证 Greasy Fork 打包时，在 `127.0.0.1:5291` 提供 `/video-decoder.wasm.gz` 原始压缩文件，运行 `GYA_LOCAL_DECODER=1 npm run build:greasyfork`。`dist/greasyfork-local/` 仅用于测试，禁止作为发布产物。

可用本地 `ffmpeg` 生成兼容性测试样本。例如生成带索引的 H.264 AVI 和 WMV2 视频时执行以下命令。

```sh
ffmpeg -f lavfi -i testsrc2=duration=12:size=320x180:rate=10 -an -g 10 -c:v libx264 sample.avi
ffmpeg -f lavfi -i testsrc2=duration=12:size=320x180:rate=10 -an -g 10 -c:v wmv2 sample.wmv
```

其他组合包括 `libx264` 与 `.flv`、`mpeg4` 与 `.avi`、`flv` 与 `.flv`、`rv20` 与 `.rm`。RV30、RV40 使用 [FFmpeg FATE](https://fate-suite.ffmpeg.org/real/) 中的 `rv30.rm` 和 `spygames-2MB.rmvb` 片段，只验证可读部分。测试媒体不随脚本分发。用支持 Range 的服务器测试冷启动，再次加载应命中缓存。取消任务后检查 Worker 已退出。

## 许可证

FFmpeg 版权所有归 FFmpeg 开发者所有。本组件按 [GNU LGPL 2.1 或后续版本](COPYING.LGPLv2.1) 分发，允许按照许可证修改、重新链接和调试替换版本。WASI libc 和 compiler-rt 的权利声明分别见 [WASI-NOTICE](WASI-NOTICE) 与 [LLVM-NOTICE](LLVM-NOTICE)。发布二进制时应同时提供对应源码、许可证及可重建组件的材料。
