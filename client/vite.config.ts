import path from "path"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    port: 5173,
    proxy: {
      // 后端端口可用 VITE_BACKEND_URL 覆盖（默认 8000），
      // 便于在不同端口上并行启动多套实例而不改动仓库默认配置。
      "/api": process.env.VITE_BACKEND_URL || "http://127.0.0.1:8000",
    },
  },
})
