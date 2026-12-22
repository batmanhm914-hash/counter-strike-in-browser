import { defineConfig } from 'vite';

const base = process.env.BASE_PATH ||
  (process.env.GHPAGES ? '/counter-strike-in-browser/' : '/');

const wavedashHtml = {
  name: 'wavedash-html',
  transformIndexHtml: (html, ctx) =>
    ctx.server || process.env.VITE_WAVEDASH !== '1'
      ? html
      : html
          .replace(/<title>[^<]*<\/title>/, '<title>Site Hold</title>')
          .replace(/<span class="map">[\s\S]*?Defend A<\/span>/,
            '<span class="map">Dune Yard <span>A site</span> · Defender · Hold A</span>'),
  configurePreviewServer(server) {
    server.middlewares.use((req, res, next) => {
      const path = (req.url || '').split('?')[0];

      if (path === '/' || path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (path.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.(js|css|mjs)$/.test(path)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.(ogg|mp3|wav|mp4|webm|glb|gltf|bin|png|jpg|jpeg|webp|ktx2|basis|woff2?)$/i.test(path)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }

      next();
    });
  }
};

const wsProxy = {
  '/ws': {
    target: 'ws://127.0.0.1:3000',
    ws: true
  }
};

export default defineConfig(({ mode }) => {
  if (mode === 'wavedash') process.env.VITE_WAVEDASH = '1';

  return {
    plugins: [wavedashHtml],
    root: '.',
    base,
    publicDir: 'public',
    server: {
      port: 5188,
      strictPort: true,
      open: false,
      allowedHosts: ['.trycloudflare.com'],
      proxy: wsProxy
    },
    preview: {
      port: 5189,
      allowedHosts: ['.trycloudflare.com'],
      proxy: wsProxy
    },
    build: {
      outDir: 'dist',
      target: 'esnext'
    }
  };
});
