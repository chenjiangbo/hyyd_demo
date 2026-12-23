import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'h5',
  base: '/h5/dajia-pension/',
  plugins: [react()],
  build: { outDir: '../dist-h5', emptyOutDir: true },
  server: {
    port: 5175,
    proxy: { '/api': { target: 'http://localhost:13000', changeOrigin: true } }
  }
})

