import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { DEFAULT_ADMIN_API_ORIGIN } from "../../packages/admin-contracts/src/index.ts";
import { DEFAULT_REVIEWER_WEB_ORIGIN } from "../../packages/reviewer-contracts/src/index.ts";

export default defineConfig(({ mode }) => {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const env = loadEnv(mode, root, "VITE_");
  const apiUrl = env.VITE_REVIEWER_API_URL || DEFAULT_ADMIN_API_ORIGIN;
  let cspOrigin = DEFAULT_ADMIN_API_ORIGIN;
  try { cspOrigin = new URL(apiUrl).origin; } catch { /* Vite reports an invalid API URL at request time. */ }
  const port = Number(new URL(DEFAULT_REVIEWER_WEB_ORIGIN).port || 4400);
  return {
    root,
    plugins: [
      react(),
      {
        name: "reviewer-api-csp",
        transformIndexHtml(html) {
          return html.replaceAll("__REVIEWER_API_ORIGIN__", cspOrigin);
        },
      },
    ],
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      proxy: {
        "/api/review": { target: apiUrl, changeOrigin: false },
      },
    },
    build: { outDir: "../../dist/reviewer-web", emptyOutDir: true },
  };
});
