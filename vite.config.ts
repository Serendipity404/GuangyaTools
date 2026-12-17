import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import monkey from 'vite-plugin-monkey';

const decoderHash = 'eceee5046bfea3191850643af8ab48776bd6b6af677df0e6407fa8f54e8a6877';
const decoderRevision = process.env.GYA_DECODER_REVISION ?? '0ddf9205dcef6e101b249af8dfaf4c31829907ea';
const localDecoder = process.env.GYA_LOCAL_DECODER === '1';
const decoderURL = localDecoder ? `http://127.0.0.1:5291/video-decoder.wasm.gz#sha256=${decoderHash}` : `https://raw.githubusercontent.com/Serendipity404/GuangyaTools/${decoderRevision}/src/assets/video-decoder.wasm.gz#sha256=${decoderHash}`;

export default defineConfig(({ mode }) => ({
  build: mode === 'greasyfork' ? { outDir: localDecoder ? 'dist/greasyfork-local' : 'dist/greasyfork' } : {},
  resolve: { alias: { '@': resolve(process.cwd(), 'src') } },
  plugins: [
    {
      name: 'verify-video-decoder',
      buildStart() {
        if (mode === 'greasyfork' && !localDecoder && !/^[a-f0-9]{40}$/.test(decoderRevision)) {
          this.error('请通过 GYA_DECODER_REVISION 指定已上传新版解码器的完整提交哈希，本地验证可设 GYA_LOCAL_DECODER=1');
        }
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
        version: '0.1.22',
        ...(mode === 'greasyfork' ? { resource: { gyDecoder: decoderURL } } : {}),
        author: 'Serendipity404',
        license: 'MIT AND LGPL-2.1-or-later AND LGPL-3.0-or-later',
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
    // vite-plugin-monkey otherwise rewrites the verified ESM blob to System.import,
    // which expects System.register and pulls two extra scripts into every page.
    {
      name: 'master-native-esm',
      apply: 'build',
      enforce: 'post',
      transform(code, id) {
        if (id.endsWith('/masterPlayer/av.ts'))
          return code.replace(/import\(\s*(?:\/\*.*?\*\/\s*)?moduleUrl\s*\)/, '__gyaNativeImport(moduleUrl)');
      },
      generateBundle: {
        order: 'post',
        handler(_, bundle) {
          for (const [name, entry] of Object.entries(bundle)) {
            if (!name.endsWith('.user.js')) continue;
            const code = entry.type === 'asset' ? String(entry.source) : entry.code;
            if (!code.includes('__gyaNativeImport(')) this.error('Master ESM import missing');
            const result = code.replace('__gyaNativeImport(', 'import(');
            if (entry.type === 'asset') entry.source = result;
            else entry.code = result;
          }
        },
      },
    },
  ],
}));
