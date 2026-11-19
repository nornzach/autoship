import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom'] },
  server: {
    port: 4100, strictPort: true,
    proxy: { '/api': { target: process.env.API_PROXY ?? 'http://127.0.0.1:4101' }, '/healthz': { target: process.env.API_PROXY ?? 'http://127.0.0.1:4101' } },
  },
  build: {
    outDir: '../../dist/web', emptyOutDir: true,
    rollupOptions: { output: { manualChunks(id) {
      if (!id.includes('node_modules')) return;
      if (id.includes('react-router') || id.includes('@remix-run')) return 'vendor-router';
      if (id.includes('@tanstack')) return 'vendor-query';
      if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) return 'vendor-react';
      return 'vendor';
    } } },
  },
});
