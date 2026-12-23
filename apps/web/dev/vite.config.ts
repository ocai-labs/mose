// The page with a local mock of the host (dev/mock-host.ts): `pnpm --filter @mose/web mock`, then open the URL Vite
// prints. Not used by the build.
import { fileURLToPath } from 'node:url';
import { defineConfig, mergeConfig } from 'vite';
import base from '../vite.config.ts';
import { mockHost } from './mock-host.ts';

export default mergeConfig(
  base,
  defineConfig({
    root: fileURLToPath(new URL('..', import.meta.url)),
    plugins: [mockHost()],
    server: { port: 5178, strictPort: true, host: '127.0.0.1' },
  }),
);
