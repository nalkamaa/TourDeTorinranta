import { defineConfig } from 'vite';
import { xinputBridgePlugin } from './scripts/xinputBridgePlugin';

export default defineConfig({
  base: './',
  plugins: [xinputBridgePlugin()],
  server: {
    port: 5173,
    strictPort: false,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1200,
  },
});
