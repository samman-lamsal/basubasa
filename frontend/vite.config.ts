import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Dev server on http://localhost:5173. The r11 API (local staging) runs on 127.0.0.1:3000 with NODE_ENV=development,
// which allows http://localhost:* origins via CORS. Production builds call same-origin /api behind nginx.
export default defineConfig({
  plugins: [react()],
  // fs.allow '..': the legal pages import the review drafts from ../legal_drafts_v1 (dev server only).
  server: { port: 5173, strictPort: true, host: 'localhost', fs: { allow: ['..'] } },
  build: { sourcemap: false, target: 'es2022' },
});
