import { defineConfig, loadEnv } from 'vite';

// Dev server proxies REST calls to FastAPI so the browser sees one origin.
//   VITE_API_TARGET=http://192.168.1.50:8000 npm run dev   (Pi on the LAN)
//   VITE_WS_URL=ws://192.168.1.50:8765                    (edge WebSocket)
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  return {
    server: {
      port: 5173,
      proxy: { '/api': { target: env.VITE_API_TARGET || 'http://localhost:8000', changeOrigin: true } },
    },
    build: {
      outDir: 'dist', chunkSizeWarningLimit: 900, sourcemap: false,
      rollupOptions: { input: { main: 'index.html', login: 'login.html' } },   // two pages: twin + sign-in
    },
  };
});
