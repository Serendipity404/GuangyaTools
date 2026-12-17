// FFmpeg 7.1.1 LGPL-2.1-or-later. One reactor per job, destroyed with its Worker.
#include <libavformat/avformat.h>
#include <libavcodec/avcodec.h>
#include <libswscale/swscale.h>
#include <libavutil/imgutils.h>
#include <math.h>

__attribute__((import_module("env"), import_name("readBlock")))
extern int read_block(double offset, uint8_t *dst, int length);
static int64_t position, size;
static AVFormatContext *input;
static AVCodecContext *decoder;
static AVStream *stream;
static AVPacket *packet;
static AVFrame *frame;
static int width, height;
static uint8_t rgba[480*480*4];
static int read_bytes(void *opaque, uint8_t *dst, int n) {
    if (position >= size) return AVERROR_EOF;
    n = read_block(position, dst, FFMIN(n, size-position));
    if (n <= 0) return AVERROR(EIO);
    position += n;
    return n;
}
static int64_t seek_bytes(void *opaque, int64_t off, int whence) {
    whence &= ~AVSEEK_FORCE;
    if (whence == AVSEEK_SIZE) return size;
    if (whence == SEEK_END) off += size;
    else if (whence == SEEK_CUR) off += position;
    else if (whence != SEEK_SET) return AVERROR(EINVAL);
    if (off < 0 || off > size) return AVERROR(EINVAL);
    return position = off;
}
#define API(name) __attribute__((export_name(#name)))
API(openVideo) int openVideo(double bytes) {
    size = bytes;
    av_log_set_level(AV_LOG_QUIET);
    av_max_alloc(32*1024*1024);
    input = avformat_alloc_context();
    uint8_t *buf = av_malloc(65536);
    if (!input || !buf) return -1;
    input->pb = avio_alloc_context(buf, 65536, 0, NULL, read_bytes, NULL, seek_bytes);
    if (!input->pb) return -1;
    input->flags |= AVFMT_FLAG_CUSTOM_IO;
    input->probesize = 512*1024;
    input->max_analyze_duration = AV_TIME_BASE;
    input->max_streams = 32;
    input->max_index_size = 4*1024*1024;
    if (avformat_open_input(&input, NULL, NULL, NULL) < 0) return -2;
    avformat_find_stream_info(input, NULL);
    int i = av_find_best_stream(input, AVMEDIA_TYPE_VIDEO, -1, -1, NULL, 0);
    if (i < 0) return -3;
    stream = input->streams[i];
    const AVCodec *codec = avcodec_find_decoder(stream->codecpar->codec_id);
    if (!codec) return -4;
    decoder = avcodec_alloc_context3(codec);
    if (!decoder || avcodec_parameters_to_context(decoder, stream->codecpar) < 0) return -5;
    decoder->max_pixels = 4096*2304;
    decoder->thread_count = 1;
    // Only a random-access picture is needed. Avoid retaining a full Main10 GOP.
    if (codec->id == AV_CODEC_ID_HEVC) decoder->skip_frame = AVDISCARD_NONKEY;
    packet = av_packet_alloc();
    frame = av_frame_alloc();
    if (!packet || !frame || avcodec_open2(decoder, codec, NULL) < 0) return -6;
    return codec->id == AV_CODEC_ID_H264 ? 1 : 0;
}
API(seconds) double seconds(void) { return input->duration > 0 ? input->duration / (double)AV_TIME_BASE : 0; }
API(extra) uint8_t *extra(void) { return decoder->extradata; }
API(extraSize) int extraSize(void) { return decoder->extradata_size; }
API(data) uint8_t *data(void) { return packet->data; }
API(length) int length(void) { return packet->size; }
API(packetPos) double packetPos(void) { return packet->pos >= 0 ? packet->pos : packet->dts; }
API(outWidth) int outWidth(void) { return width; }
API(outHeight) int outHeight(void) { return height; }
static int next_video(int key) {
    for (int i=0; i<4096; ++i) {
        av_packet_unref(packet);
        if (av_read_frame(input, packet) < 0) break;
        if (packet->stream_index == stream->index && (!key || (packet->flags & AV_PKT_FLAG_KEY))) return 1;
    }
    return 0;
}
API(seekKey) int seekKey(double seconds) {
    int64_t ts = av_rescale_q((int64_t)(seconds * AV_TIME_BASE), AV_TIME_BASE_Q, stream->time_base);
    if (stream->start_time != AV_NOPTS_VALUE) ts += stream->start_time;
    avcodec_flush_buffers(decoder);
    if (av_seek_frame(input, stream->index, ts, AVSEEK_FLAG_BACKWARD) < 0 && seconds > 0) return 0;
    return next_video(1);
}
API(decode) uint8_t *decode(void) {
    for (int i=0; i<24; ++i) {
        if (avcodec_send_packet(decoder, packet) < 0) return NULL;
        if (decoder->codec_id == AV_CODEC_ID_HEVC && i == 0) {
            // Drain reordered keyframes without reading the following GOP.
            avcodec_send_packet(decoder, NULL);
        }
        if (avcodec_receive_frame(decoder, frame) == 0) {
            if (frame->width <= 0 || frame->height <= 0) return NULL;
            double scale = fmin(1,480.0 / FFMAX(frame->width,frame->height));
            width = FFMAX(1, (int)(frame->width*scale));
            height = FFMAX(1, (int)(frame->height*scale));
            struct SwsContext *s = sws_getContext(frame->width,frame->height,frame->format,width,height,AV_PIX_FMT_RGBA,SWS_BILINEAR,NULL,NULL,NULL);
            if (!s) return NULL;
            uint8_t *dst[4] = { rgba }; int stride[4] = { width*4 };
            int rows = sws_scale(s,(const uint8_t *const *)frame->data,frame->linesize,0,frame->height,dst,stride);
            sws_freeContext(s);
            av_frame_unref(frame);
            return rows == height ? rgba : NULL;
        }
        if (!next_video(0)) break;
    }
    return NULL;
}
