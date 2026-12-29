import solid from '@solidjs/vite-plugin';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  resolve: { alias: { '@age/age-encryption': 'age-encryption' } },
  plugins: [
    solid({ compiler: 'native', hot: false, solid: { delegateEvents: false } }),
  ],
  build: {
    assetsDir: '_ui/assets',
    manifest: 'manifest.json',
    assetsInlineLimit: 0,
  },
});
