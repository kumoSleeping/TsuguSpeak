import { defineConfig } from "vite";

const backend = "http://127.0.0.1:8090";

export default defineConfig({
  server: {
    proxy: {
      "/v1": { target: backend, ws: true },
      "/_ir": backend,
      "/livekit": { target: backend, ws: true },
    },
  },
  build: { outDir: "dist", reportCompressedSize: true },
});
