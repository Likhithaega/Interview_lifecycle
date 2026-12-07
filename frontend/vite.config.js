import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// /api/* is forwarded to the Python API, so the browser never talks to the LLM directly.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://localhost:5080", changeOrigin: true }
    }
  }
});
