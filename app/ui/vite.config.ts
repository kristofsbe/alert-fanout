// Operator UI: TanStack Start on Vite. The browser talks to the API at the same origin under
// /api; this server proxies /api to API_URL (dev and preview), so the API needs no CORS.
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig } from "vite-plus";

const apiUrl = process.env["API_URL"] ?? "http://127.0.0.1:3000";
const proxy = {
  "/api": {
    target: apiUrl,
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/api/, ""),
  },
};

export default defineConfig({
  plugins: [
    tanstackStart({
      // The generated route tree keeps the repo's import style (relative imports with extension).
      router: { addExtensions: true, quoteStyle: "double", semicolons: true },
    }),
  ],
  oxc: { jsx: { runtime: "automatic" } },
  // parcel-editor loads MapLibre's worker with `?worker&url`; pre-bundling breaks that import.
  optimizeDeps: { exclude: ["maplibre-gl"] },
  build: {
    rolldownOptions: {
      // TanStack Router marks its modules "use client"; bundling for the browser drops that, as
      // intended (no React Server Components here).
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning);
      },
    },
  },
  server: { proxy },
  preview: { proxy },
});
