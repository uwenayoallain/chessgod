import { resolve } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, lazyPlugins } from 'vite-plus'
import react from '@vitejs/plugin-react'
import { isContentNamed, isKeptFile } from './scripts/content-named'

const serverOptions = {
  // Vite refuses requests for any host it does not know, so the public
  // hostname behind the Cloudflare tunnel got a 403 on every page.
  allowedHosts: ['chess.uwe.rw', ...(process.env.ALLOWED_HOSTS?.split(',').filter(Boolean) ?? [])],
  headers: {
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Opener-Policy': 'same-origin',
  },
  proxy: {
    '/api': {
      // Inside the compose stack `localhost` is the frontend container
      // itself, so every proxied request answered 502; compose points this
      // at the backend service.
      target: process.env.API_PROXY_TARGET ?? 'http://localhost:18000',
      changeOrigin: true,
    },
  },
}

export default defineConfig({
  fmt: {
    singleQuote: true,
    semi: false,
  },
  lint: {
    jsPlugins: [{ name: 'vite-plus', specifier: 'vite-plus/oxlint-plugin' }],
    rules: { 'vite-plus/prefer-vite-plus-imports': 'error' },
    options: { typeAware: true, typeCheck: true },
  },
  optimizeDeps: {
    exclude: ['@lichess-org/stockfish-web'],
  },
  plugins: lazyPlugins(() => [
    react(),
    {
      // The preview server sent hashed /assets/* with "no-cache", so every
      // visit revalidated chunks whose names change with their content. They
      // can be kept for good; index.html, which names them, must not be.
      // The engine's network is named by its own SHA-256 the same way, and at
      // 98MB it is the one file worth keeping most: sent "no-cache" it could
      // be held by neither a browser's HTTP cache nor Cloudflare's edge, so
      // every first download came up the laptop's own uplink (65s measured).
      name: 'immutable-assets',
      configurePreviewServer(server) {
        const served = resolve(server.config.root, server.config.build.outDir)
        server.middlewares.use((req, res, next) => {
          if (isContentNamed(req.url)) {
            // Decided by the file, not by the answer: a name with no file
            // behind it falls back to index.html with a 200, and Cloudflare's
            // revalidation of that is a 304 with no content type, which got
            // the year-long header and pinned the app's HTML under a missing
            // network's name at the edge. A missing name is "no-store", so
            // neither a browser nor the edge holds what stands in for it.
            const cacheControl = isKeptFile(served, req.url)
              ? 'public, max-age=31536000, immutable'
              : 'no-store'
            const writeHead = res.writeHead.bind(res)
            res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
              if (statusCode < 400) {
                // sirv passes its own Cache-Control in the headers object,
                // which would win over a header set beforehand.
                const headers = rest.find(
                  (value): value is Record<string, unknown> =>
                    value != null && typeof value === 'object' && !Array.isArray(value),
                )
                if (headers) {
                  for (const key of Object.keys(headers)) {
                    if (key.toLowerCase() === 'cache-control') delete headers[key]
                  }
                }
                res.setHeader('Cache-Control', cacheControl)
              }
              return (writeHead as (...args: unknown[]) => typeof res)(statusCode, ...rest)
            }) as typeof res.writeHead
          }
          next()
        })
      },
    },
    {
      name: 'cross-origin-isolation',
      configureServer(server) {
        server.middlewares.use((_, res, next) => {
          res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
          res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
          next()
        })
      },
    },
  ]),
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          // React on its own: it changes a few times a year and the app
          // changes daily. In the app's chunk its bytes were re-downloaded
          // after every deploy because the chunk's hash moved with ours.
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'react'
          }

          if (
            id.includes('/node_modules/chess.js/') ||
            id.includes('/node_modules/react-chessboard/')
          ) {
            return 'chess'
          }

          if (
            id.includes('/node_modules/@tanstack/react-query/') ||
            id.includes('/node_modules/axios/') ||
            id.includes('/node_modules/zustand/')
          ) {
            return 'query'
          }

          return undefined
        },
      },
    },
  },
  server: serverOptions,
  // The production build is served the same way: the engine's threads need
  // cross-origin isolation, and the API sits behind the same proxy.
  preview: serverOptions,
  worker: {
    format: 'es',
  },
  test: {
    environment: 'node',
    // Node 25+ ships its own experimental `localStorage` global, which is
    // undefined until `--localstorage-file` is given and shadows jsdom's in
    // every jsdom test: 16 files failed on `window.localStorage.getItem`. The
    // app runs in a browser and never wants Node's copy, so switch it off.
    execArgv: ['--no-experimental-webstorage'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'tests/**/*.test.ts', 'tests/**/*.test.tsx'],
  },
})
