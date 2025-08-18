import { defineConfig } from 'vite'

export default defineConfig({
  base: '/tides/',
  server: {
    port: 5173,
    proxy: {
      '/ukho': {
        target: 'https://admiraltyapi.azure-api.net',
        changeOrigin: true,
        secure: true,
        rewrite: p => p.replace(/^\/ukho/, '/uktidalapi/api/v1'),
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq) => {
            proxyReq.setHeader('Ocp-Apim-Subscription-Key', process.env.UKHO_KEY || '0f914c54b5ff4d55a1d197e36e496e2d');
            proxyReq.setHeader('Accept', 'application/json');
          });
        },
      }
    }
  }
})
