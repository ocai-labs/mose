import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

// rehype-katex turns KaTeX's HTML string into hast through hast-util-from-html-isomorphic, whose browser build
// parses it with <template>.innerHTML. The CSP (style-src 'self') then reports every KaTeX style="…" attribute,
// although React re-applies them as properties afterwards. The package's default build parses with parse5, no DOM.
const katexHtmlWithoutDom: Plugin = {
  name: 'katex-html-without-dom',
  enforce: 'pre',
  async resolveId(source, importer, options) {
    if (source !== 'hast-util-from-html-isomorphic') return;
    const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
    return resolved && { ...resolved, id: resolved.id.replace(/lib[\\/]browser\.js$/, 'index.js') };
  },
};

// The host serves dist/ on 127.0.0.1 under a strict CSP (script-src 'self'), so the build must not emit inline
// scripts. dev/ (the local mock host) is never part of the build.
export default defineConfig({
  plugins: [katexHtmlWithoutDom, react(), tailwindcss()],
  resolve: {
    alias: [
      { find: '@', replacement: fileURLToPath(new URL('./src', import.meta.url)) },
      // `cn` with the app's type scale (src/lib/cn.ts); `cn/config` still reaches the package.
      { find: /^cn$/, replacement: fileURLToPath(new URL('./src/lib/cn.ts', import.meta.url)) },
    ],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        app: fileURLToPath(new URL('./index.html', import.meta.url)),
        mermaid: fileURLToPath(new URL('./mermaid-frame.html', import.meta.url)),
      },
    },
    // The host permits fonts from this origin, but not data: URLs.
    assetsInlineLimit: file => (/[\\/]katex[\\/]/i.test(file) ? false : undefined),
  },
});
