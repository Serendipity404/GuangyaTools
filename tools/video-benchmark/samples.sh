#!/usr/bin/env bash
set -eu
cd "${1:?output directory}"
encode() {
  ffmpeg -y -loglevel error -f lavfi -i testsrc2=duration=12:size=640x360:rate=12 -an -threads 3 -g 12 "$@"
}
encode -c:v libx264 -bf 0 tail.mp4
encode -r 25 -bf 2 -c:v mpeg1video -b:v 3M -output_ts_offset 4 -f mpeg mpeg1.mpg
encode -r 25 -bf 2 -c:v mpeg2video -b:v 3M -output_ts_offset 4 -f mpeg mpeg2.mpeg
for target in sample.mov sample.mkv sample.flv sample.avi; do
  ffmpeg -loglevel error -y -i tail.mp4 -c copy "$target"
done
ffmpeg -loglevel error -y -i tail.mp4 -c copy -movflags +faststart head.mp4
ffmpeg -loglevel error -y -i tail.mp4 -c copy -hls_time 2 -hls_list_size 0 sample.m3u8
encode -c:v libx264 -g 60 long.mp4
encode -c:v libx265 -x265-params log-level=error:pools=2 -tag:v hvc1 hevc.mp4
encode -c:v libvpx-vp9 -speed 6 -deadline realtime vp9.webm
encode -c:v libaom-av1 -cpu-used 8 -usage realtime av1.webm
encode -c:v wmv2 sample.wmv
ffmpeg -y -loglevel error -f lavfi -i testsrc2=duration=60:size=1280x720:rate=24 -threads 4 -g 48 -c:v libx264 -preset veryfast -movflags +faststart large.mp4
