import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import monkey from 'vite-plugin-monkey';

export default defineConfig({
  resolve: { alias: { '@': resolve(process.cwd(), 'src') } },
  plugins: [
    vue(),
    monkey({
      entry: 'src/main.ts',
      userscript: {
        name: '光鸭网盘工具箱',
        namespace: 'https://github.com/guangya-tools',
        version: '0.1.20',
        license: 'MIT',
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
});
