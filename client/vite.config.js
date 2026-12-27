import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The CSP only allows files from the daemon itself, so nothing may be inlined as data: URLs.
  build: { assetsInlineLimit: 0, target: 'es2023', modulePreload: { polyfill: false } },
});
