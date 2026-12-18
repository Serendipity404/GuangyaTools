#!/usr/bin/env bash
# Linux, clang/lld/llvm 21.1.8, make, dpkg-deb, curl, xz, gzip.
set -euo pipefail
export LC_ALL=C
root=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"
fetch_verified() {
  if [[ -n ${DECODER_CACHE:-} && -f $DECODER_CACHE/$2 ]]; then
    cp "$DECODER_CACHE/$2" "$2"
  else
    curl --fail --silent --show-error --location --retry 3 "$1" -o "$2"
  fi
  echo "$3  $2" | sha256sum -c -
}
fetch_verified https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.xz ff.tar.xz 733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1
fetch_verified https://archive.ubuntu.com/ubuntu/pool/universe/w/wasi-libc/wasi-libc_0.0~git20250726.3f7eb4c-4_all.deb wasi.deb 87c610c51c25220d6342345422842a70497f994e9b3d0b539e5f7f8ce23df864
fetch_verified https://archive.ubuntu.com/ubuntu/pool/universe/l/llvm-toolchain-21/libclang-rt-21-dev-wasm32_21.1.8-6ubuntu1_all.deb rt.deb cae73a1c6928b5943fbd539baddaeb964dd1f115d35243fc4f7c51e35079dd51
fetch_verified https://registry.npmjs.org/binaryen/-/binaryen-123.0.0.tgz binaryen.tgz 11fcbcb97b5c8da3990106fb4e2d364ba95ddf313d7c0e61ca8e8c7948600f7f
tar xzf binaryen.tgz package/bin/wasm-opt
for package in wasi rt; do dpkg-deb -x "$package.deb" sysroot; done
tar xf ff.tar.xz
cd ffmpeg-7.1.1
sys=$work/sysroot/usr
cc=(clang-21 --target=wasm32-wasi --sysroot="$sys" -resource-dir="$sys/lib/llvm-21/lib/clang/21" -isystem /usr/lib/llvm-21/lib/clang/21/include)
libs=(-lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-mman -lwasi-emulated-getpid)
./configure --disable-everything --disable-autodetect --disable-network --disable-programs --disable-doc \
  --disable-debug --disable-pthreads --disable-asm --disable-runtime-cpudetect --disable-avfilter \
  --disable-avdevice --disable-swresample --enable-small --enable-cross-compile --arch=wasm32 --target-os=none \
  --cc="${cc[*]}" --ar=llvm-ar --ranlib=llvm-ranlib --nm=llvm-nm \
  --extra-cflags='-O3 -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_MMAN -D_WASI_EMULATED_GETPID -fno-signed-zeros' \
  --extra-ldflags="${libs[*]}" --enable-demuxer=avi,asf,rm,flv,mov,matroska,mpegps,mpegvideo \
  --enable-decoder=mpeg1video,mpeg2video,hevc,vp8,vp9,h264,wmv1,wmv2,wmv3,vc1,rv10,rv20,rv30,rv40,mpeg4,msmpeg4v3,flv,h263 \
  --enable-parser=mpegvideo,hevc,vp8,vp9,h264,mpeg4video,vc1,h263
make -j"${JOBS:-8}"
"${cc[@]}" -I. -Oz -mexec-model=reactor -Wl,--export=malloc,--strip-all,--max-memory=201326592,-z,stack-size=2097152 \
  "$root/tools/video-decoder/decoder.c" libavformat/libavformat.a libavcodec/libavcodec.a \
  libswscale/libswscale.a libavutil/libavutil.a "${libs[@]}" -o reactor.wasm
# Suspend only the AVIO read import on browsers without native JSPI.
node "$work/package/bin/wasm-opt" reactor.wasm --all-features --asyncify \
  --pass-arg=asyncify-imports@env.readBlock -o async.wasm
# Full -Oz on the Asyncify-expanded HEVC code can exhaust Binaryen's WASM heap.
node "$work/package/bin/wasm-opt" async.wasm --all-features -O1 -o decoder.wasm
sha256sum decoder.wasm
gzip -n -9 -c decoder.wasm > "$root/src/assets/video-decoder.wasm.gz"
