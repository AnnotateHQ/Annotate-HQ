import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'fs';
import path from 'path';

const { version } = JSON.parse(readFileSync(path.resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string;
};

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(version),
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        // Split the largest libraries into their own cacheable chunks. Combined
        // with route-level lazy loading, Konva (editor) and Recharts (stats) are
        // fetched only when those pages open; react-vendor is cached across deploys.
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('konva')) return 'konva'; // konva + react-konva (editor)
          if (id.includes('recharts') || id.includes('d3-')) return 'charts'; // statistics
          if (id.includes('hls.js')) return 'hls'; // video player
          if (id.includes('node_modules/react')) return 'react-vendor'; // react/-dom/-router
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    // unit tests live under src/ as *.test.*; the e2e/ Playwright specs are run
    // separately by `npm run test:e2e`, never by Vitest.
    include: ['src/**/*.test.{ts,tsx}'],
  },
});
