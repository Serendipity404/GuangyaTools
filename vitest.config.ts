import { resolve } from 'node:path';
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '$': resolve(process.cwd(), 'src/test/monkeyStub.ts'),
      '@': resolve(process.cwd(), 'src'),
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['src/test/videoSetup.ts'],
    include: ['src/**/*.test.ts'],
  },
});
