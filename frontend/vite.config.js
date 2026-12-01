/**
 * Vite configuration.
 *
 * Two decisions worth knowing about:
 *
 * 1. **API calls are same-origin (`/api/...`) in development** and the dev server
 *    proxies them to the backend. That keeps the browser free of any hardcoded
 *    `http://localhost:8001`, which means the exact same build works when it is
 *    served behind nginx in Docker, when it is opened from another machine on the
 *    LAN, or when the backend runs on a different port - you change one variable
 *    here (`VITE_PROXY_TARGET`) instead of rebuilding the app.
 *    Set `VITE_API_URL` instead if you prefer direct calls + backend CORS.
 *
 * 2. `server.host` is 0.0.0.0 so the containerised setup (docker compose) can
 *    expose the dev server without an extra flag.
 */
import path from "node:path";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const proxyTarget = env.VITE_PROXY_TARGET || "http://127.0.0.1:8001";
  const port = Number(env.VITE_PORT || 5173);

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": path.resolve(process.cwd(), "src"),
        // The extension's pure modules (extraction heuristic, tag builder) are
        // imported by tests here so that logic is covered without a browser.
        "@extension": path.resolve(process.cwd(), "../extension"),
      },
    },
    server: {
      host: "0.0.0.0",
      // The extension's pure modules are imported by tests (see `@extension`
      // above); they live outside this Vite root, so serving them must be allowed.
      fs: { allow: [path.resolve(process.cwd(), "..")] },
      port,
      strictPort: false,
      // The preview environment and Docker both reach this through a proxy;
      // disabling host checks keeps that working.
      allowedHosts: true,
      watch: {
        // Required inside Docker/WSL mounts, where inotify events can be lost.
        usePolling: env.VITE_USE_POLLING === "true",
      },
      proxy: {
        "/api": {
          target: proxyTarget,
          changeOrigin: false,
          // SSE must not be buffered by the proxy, and long streams must not be
          // cut off while the model is thinking.
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq) => proxyReq.setHeader("X-Forwarded-Prefix", ""));
            proxy.on("error", (err, _req, res) => {
              if (res && !res.headersSent && typeof res.writeHead === "function") {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    detail: `Dev proxy cannot reach the backend at ${proxyTarget}. Is 'uvicorn app.main:app --port 8001' running? (${err.message})`,
                  }),
                );
              }
            });
          },
        },
      },
    },
    preview: { host: "0.0.0.0", port },
    build: {
      outDir: "dist",
      sourcemap: true,
      // React + react-query + radix + markdown + highlight.js: warn loudly if a
      // refactor ever makes the initial payload regress.
      chunkSizeWarningLimit: 900,
      rollupOptions: {
        output: {
          // Function form, not the object shorthand: Vite 8 bundles through
          // Rolldown, which accepts only a function here. Order matters - the
          // markdown pipeline has to be tested before `react`, because
          // `react-markdown` would otherwise match the react chunk.
          manualChunks(id) {
            if (!id.includes("node_modules")) return undefined;
            if (/node_modules\/(react-markdown|remark-|rehype-|micromark|mdast-|hast-|unist-|parse5|property-information|vfile|highlight\.json|lowlight)/.test(id)) return "markdown";
            if (/node_modules\/(@tanstack|zustand|framer-motion|motion-|@radix-ui|aria-hidden|use-sidecar|get-nonce)/.test(id)) return "ui";
            if (/node_modules\/(react|react-dom|react-router|scheduler|use-sync-external-store|setcookie-parser)/.test(id)) return "react";
            return undefined;
          },
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: "./src/test/setup.js",
      css: false,
      restoreMocks: true,
      exclude: ["node_modules", "dist"],
    },
  };
});
