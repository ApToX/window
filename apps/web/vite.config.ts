import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Keeps the browser on one origin; the gateway stays reachable at /api.
    proxy: {
      '/api': {
        target: process.env.API_URL ?? 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
  build: {
    rolldownOptions: {
      output: {
        // Libraries change less often than the app, so they cache separately.
        codeSplitting: {
          groups: [
            { name: 'mui', test: /node_modules[\\/](@mui|@emotion)/ },
            { name: 'vendor', test: /node_modules/ },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/setup-tests.ts'],
    // Files run in parallel, each with its own jsdom + MUI, so full-page tests slow to 2-3 s
    // under CPU contention (more with coverage); the 5 s default is too tight.
    testTimeout: 15_000,
    coverage: { provider: 'v8', include: ['src/**/*.{ts,tsx}'] },
  },
});
