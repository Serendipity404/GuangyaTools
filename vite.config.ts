import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import monkey from 'vite-plugin-monkey';

const decoderHash = '9e0fe46e610f07579c89548ec7cfd6cd8f9b166f8401075706117b4b25f0c731';
const decoderRevision = '9828cc898ab2118423e11d70e60d91642e5de6b8';
const decoderURL = `https://raw.githubusercontent.com/Serendipity404/GuangyaTools/${decoderRevision}/src/assets/video-decoder.wasm.gz#sha256=${decoderHash}`;

export default defineConfig(({ mode }) => ({
  build: mode === 'greasyfork' ? { outDir: 'dist/greasyfork' } : {},
  resolve: { alias: { '@': resolve(process.cwd(), 'src') } },
  plugins: [
    {
      name: 'verify-video-decoder',
      buildStart() {
        const bytes = readFileSync(resolve('src/assets/video-decoder.wasm.gz'));
        if (createHash('sha256').update(bytes).digest('hex') !== decoderHash) {
          this.error('视频解码组件校验失败，请检查 tools/video-decoder/build.sh 的构建结果');
        }
      },
    },
    vue(),
    monkey({
      entry: 'src/main.ts',
      userscript: {
        name: '光鸭网盘工具箱',
        namespace: 'https://github.com/Serendipity404/GuangyaTools',
        version: '0.1.21',
        ...(mode === 'greasyfork' ? { resource: { gyDecoder: decoderURL } } : {}),
        author: 'Serendipity404',
        license: 'MIT AND LGPL-2.1-or-later',
        downloadURL: 'https://update.greasyfork.org/scripts/590593/%E5%85%89%E9%B8%AD%E7%BD%91%E7%9B%98%E5%B7%A5%E5%85%B7%E7%AE%B1.user.js',
        description: '为光鸭网盘提供快捷云添、清理、解散、批量重命名、视频缩略图及单击视频直接播放功能',
        match: [
          'http://guangyapan.com/*',
          'https://guangyapan.com/*',
          'http://www.guangyapan.com/*',
          'https://www.guangyapan.com/*',
        ],
        connect: ['api.guangyapan.com'],
        grant: ['unsafeWindow', 'GM_getValue', 'GM_setValue', 'GM_deleteValue', 'GM_setClipboard'],
        'run-at': 'document-start',
      },
      build: {
        fileName: 'guangya-tools.user.js',
      },
    }),
  ],
}));
