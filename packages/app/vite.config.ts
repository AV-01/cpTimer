import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import { attachPhoneCamera } from './server/phone-camera.js';

export default defineConfig(({ mode }) => {
  const { CPTIMER_PHONE_ORIGIN } = loadEnv(mode, process.cwd(), 'CPTIMER_');
  const phoneUrl = CPTIMER_PHONE_ORIGIN ? new URL(CPTIMER_PHONE_ORIGIN) : undefined;
  if (phoneUrl && (phoneUrl.protocol !== 'https:' || phoneUrl.href !== `${phoneUrl.origin}/`)) {
    throw new Error('CPTIMER_PHONE_ORIGIN must be an HTTPS origin without a path.');
  }
  const visionProxy={ '/api/cptimer-vision': { target:`http://127.0.0.1:${process.env.CPTIMER_VISION_PORT||8770}`,changeOrigin:false } };
  return {
    define: { __PHONE_CAMERA_ORIGIN__: JSON.stringify(phoneUrl?.origin ?? '') },
    plugins: [
      react(),

      {
        name: 'phone-camera-signaling',
        configureServer({ httpServer }) {
          if (httpServer) attachPhoneCamera(httpServer, phoneUrl?.origin);
        },
        configurePreviewServer({ httpServer }) {
          attachPhoneCamera(httpServer, phoneUrl?.origin);
        },
      },
      // Installable and fully offline: the service worker precaches the app,
      // fonts and cubing.js (scramble workers and the 3D preview included).
      VitePWA({
        registerType: 'autoUpdate',
        includeAssets: ['icon.svg'],
        manifest: {
          name: 'cpTimer',
          short_name: 'cpTimer',
          description: 'A local speedcubing timer with WCA scrambles, session statistics and video reconstruction.',
          theme_color: '#0b0d12',
          background_color: '#0b0d12',
          display: 'standalone',
          icons: [
            { src: 'icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' },
          ],
        },
        workbox: {
          // Include the local ORT WebGPU runtime as well as the app shell so
          // reconstruction can run after a reload with no network connection.
          globPatterns: ['**/*.{js,mjs,css,html,svg,woff2,wasm,txt,json}'],
          maximumFileSizeToCacheInBytes: 32 * 1024 * 1024,
        },
      }),
    ],
    // cubing.js starts its scramble search in module workers.
    worker: { format: 'es' },
    // Keep the third-party scramble worker's shared dependencies out of the
    // browser entry chunk, which mounts React and requires document.
    build: { rolldownOptions: { output: { codeSplitting: {
      groups: [{ name: 'cubing', test: /[/\\]node_modules[/\\]cubing[/\\]/ }],
    } } } },
    server: { port: 5173, strictPort: true, allowedHosts: phoneUrl ? [phoneUrl.hostname] : [],proxy:visionProxy },
    preview: { allowedHosts: phoneUrl ? [phoneUrl.hostname] : [],proxy:visionProxy },
  };
});
