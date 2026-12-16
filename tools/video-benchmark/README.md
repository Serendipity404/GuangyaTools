# 缩略图提帧对照测试

在 Linux、Chrome 155 无头模式下，每组使用同一份本地视频、同样的五个采样位置和 480 像素最长边。服务端每条连接约 8 MiB/s，支持 Range。每次媒体 URL 不同，第一轮新建页面，后四轮复用页面和已编译模块。表中取五轮中位数。测试不使用账号或网盘签名。

## 对照结果

时间单位为毫秒，每格依次为首张和全部画面。前两列是浏览器原生提帧，分别使用两个会话和一个会话。第三列使用隔离构建的 FFmpeg MOV、Matroska 解封装器加 WebCodecs。末列通过正式脚本的 `VideoCoverLoader`、调度器和 IndexedDB 测量，包含额外的加载开销。

| 视频 | 两次初始化 | 单会话 | 索引 | 正式默认路径 |
| --- | --- | --- | --- | --- |
| MP4，索引在头部 | 34 / 96 | 34 / 85 | 95 / 177 | 35 / 89 |
| MP4，索引在尾部 | 35 / 93 | 36 / 88 | 125 / 176 | 38 / 92 |
| MP4，长关键帧间隔 | 43 / 142 | 42 / 136 | 仅 2 张 | 43 / 136 |
| MP4，60 秒 720p | 55 / 288 | 54 / 286 | 246 / 597 | 62 / 291 |
| MOV，H.264 | 34 / 93 | 35 / 86 | 125 / 175 | 37 / 92 |
| MKV，H.264 | 55 / 119 | 55 / 109 | 141 / 198 | 58 / 114 |
| WebM，VP9 | 42 / 110 | 37 / 100 | 134 / 182 | 39 / 104 |
| WebM，AV1 | 43 / 125 | 43 / 124 | 138 / 225 | 43 / 116 |
| 六个视频共 30 张 | 49 / 310 | 51 / 298 | 99 / 1196 | 48 / 287 |

混合目录包含头尾索引的两份 MP4、MOV、MKV、VP9 和 AV1。下表 CPU 是 Chrome 进程组的累计 CPU 毫秒，可能超过实际等待时间。内存是每轮相对起点的 RSS 峰值增量，按 10 毫秒采样，共享页可能重复计入，无法单独代表解码器或显存。流量按服务端发出的媒体正文计，含中止前已写入缓冲区的数据。计时和进程采样都有波动。

| 样本及实现 | CPU 毫秒 | RSS 增量 MiB | 请求数 | 发送 MiB |
| --- | ---: | ---: | ---: | ---: |
| 头部索引 MP4 单会话 | 140 | 10 | 1 | 0.66 |
| 头部索引 MP4 索引提帧 | 140 | 15 | 3 | 0.72 |
| 720p MP4 单会话 | 470 | 43 | 7 | 1.97 |
| 720p MP4 索引提帧 | 330 | 44 | 8 | 3.50 |
| 混合目录双会话 | 1710 | 42 | 52 | 7.78 |
| 混合目录单会话 | 1680 | 37 | 57 | 8.65 |
| 混合目录串行索引 | 1040 | 24 | 18 | 4.52 |
| 混合目录正式加载器 | 1670 | 62 | 54 | 7.52 |

普通直链选择原生方式。串行索引在混合目录节约 CPU 和流量，但五张完成时间更长，长关键帧间隔还会缺图。正式加载器的混合目录内存增量高于单独测量的两种原生实现，不能据此承诺所有设备都降低内存。正式包保留原版解码组件。

HLS 单会话测得 60 / 122 毫秒，独立分片路径为 40 / 111 毫秒，服务端发送约 0.51 MiB，对比单会话约 0.76 MiB。HLS 不计入 FFmpeg 索引组。AVI 和 FLV 的原生路径失败，正式索引路径分别用 207 和 186 毫秒出齐五张。WMV2 软件解码得到五张，FATE 截短 RV40 片段得到一张。该环境的 HEVC 两种路径均失败，保留设备支持时的尝试及兼容转码。失败和缺帧不算作速度优势。

## 复测正式脚本

需要 Linux、Node 24 或更新版本、`google-chrome`、支持脚本所用编码的 `ffmpeg`。从仓库根目录运行以下命令。测试只读本机构建产物，向临时 Chrome 实例暴露提帧函数，并用本地样本代替网盘 API。`samples.sh` 会覆盖输出目录中的同名样本，请使用新目录。

```sh
npm run build
samples=$(mktemp -d)
bash tools/video-benchmark/samples.sh "$samples"
node tools/video-benchmark/run.mjs "$samples" split,media,default head.mp4,tail.mp4,large.mp4,mixed 5
node tools/video-benchmark/run.mjs "$samples" index,default sample.avi,sample.flv,sample.wmv,sample.m3u8 5
node tools/video-benchmark/run.mjs "$samples" cache,retry,abortDefault head.mp4,sample.avi 1
node tools/video-benchmark/run.mjs "$samples" scroll large.mp4,sample.avi 1
# 模拟缺少 JSPI 的旧内核，检查完整出帧、取消释放和断点补图
GYA_NO_JSPI=1 node tools/video-benchmark/run.mjs "$samples" index,abortDefault,retry sample.wmv,sample.avi 1
```

每行输出一条 JSON。`first` 和 `ms` 是首张与完成时间，`count` 与 `unique` 是帧数和不同图片的数量，`bytes` 是服务端发送量。`received` 仅为 Chrome 报告的部分接收量。`videos`、`jobs` 是结束时遗留的媒体元素和 Worker 数。`scroll` 挂载真实画廊，快速滚动后卸载、重新挂载，模拟切目录。`retry` 在第一张后中止并补图，`cache` 验证重访。两者的第二次加载见 `warm`。测试入口依赖构建产物中保留的函数名。

额外的 MOV/MP4 和 Matroska/WebM 索引实现只用于本次对照，正式包的 `index` 模式仅对现有扩展格式与 HLS 可用。RMVB 回归样本来自 [FFmpeg FATE](https://fate-suite.ffmpeg.org/real/spygames-2MB.rmvb)，不随工具分发。
