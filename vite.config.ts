import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import os from 'os';

// Production builds must bake a real Razorpay key id into the bundle.
// paymentService reads import.meta.env.VITE_RAZORPAY_KEY_ID at build time; if it
// is empty, checkout shows "Razorpay credentials are not configured." to every
// customer. Fail the build instead of deploying a storefront that cannot take
// payments. The key comes from .env.production (committed) or a build variable.
function requireRazorpayKeyPlugin(): Plugin {
  return {
    name: 'require-razorpay-key',
    configResolved(config) {
      if (config.command !== 'build') return;
      const key = String(config.env.VITE_RAZORPAY_KEY_ID || process.env.VITE_RAZORPAY_KEY_ID || '').trim();
      const valid =
        (key.startsWith('rzp_live_') || key.startsWith('rzp_test_')) &&
        !key.includes('placeholder') &&
        !key.includes('your_');
      if (!valid) {
        throw new Error(
          '\n[build stopped] VITE_RAZORPAY_KEY_ID is missing or invalid.\n' +
            'Set it in .env.production (public key id, starts with rzp_live_ or rzp_test_)\n' +
            'or as a build variable. Without it, checkout cannot open Razorpay.\n',
        );
      }
    },
  };
}

function uploadSessionPlugin(): Plugin {
  // In-memory store: sessionId -> { images: string[]; updatedAt: number }
  const sessions = new Map<string, { images: string[]; updatedAt: number }>();

  // Cleanup sessions older than 1 hour every 10 minutes
  // unref() so this timer never keeps `vite build` (e.g. on Vercel) alive after it finishes
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, sess] of sessions.entries()) {
      if (now - sess.updatedAt > 60 * 60 * 1000) {
        sessions.delete(id);
      }
    }
  }, 10 * 60 * 1000);
  cleanupTimer.unref();

  const getLocalIp = (): string | null => {
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
      for (const iface of interfaces[name] || []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          return iface.address;
        }
      }
    }
    return null;
  };

  const handler = (req: any, res: any, next: any) => {
    const host = req.headers.host || 'localhost:3000';
    const parsedUrl = new URL(req.url || '', `http://${host}`);

    // Set CORS headers for network testing
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Endpoint to report server LAN IP
    if (parsedUrl.pathname === '/api/server-info' && req.method === 'GET') {
      const localIp = getLocalIp();
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ localIp, port: 3000 }));
      return;
    }

    // Endpoint for mobile upload sessions
    if (parsedUrl.pathname.startsWith('/api/upload-session/')) {
      const sessionId = parsedUrl.pathname.replace('/api/upload-session/', '').trim();
      if (!sessionId) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Session ID is required' }));
        return;
      }

      if (req.method === 'GET') {
        const session = sessions.get(sessionId);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ 
          sessionId,
          images: session ? session.images : [] 
        }));
        return;
      }

      if (req.method === 'POST') {
        let body = '';
        req.on('data', (chunk: any) => {
          body += chunk;
        });
        req.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (!data.image) {
              res.statusCode = 400;
              res.setHeader('Content-Type', 'application/json');
              res.end(JSON.stringify({ error: 'Image data is required' }));
              return;
            }
            const existing = sessions.get(sessionId) || { images: [], updatedAt: Date.now() };
            existing.images.push(data.image);
            existing.updatedAt = Date.now();
            sessions.set(sessionId, existing);

            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ 
              success: true, 
              count: existing.images.length,
              sessionId 
            }));
          } catch (err: any) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
          }
        });
        return;
      }

      if (req.method === 'DELETE') {
        sessions.delete(sessionId);
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ success: true }));
        return;
      }
    }

    next();
  };

  return {
    name: 'upload-session-api',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    }
  };
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), uploadSessionPlugin(), requireRazorpayKeyPlugin()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'vendor-react': ['react', 'react-dom', 'react-router-dom'],
          'vendor-lucide': ['lucide-react'],
          'vendor-supabase': ['@supabase/supabase-js'],
        },
      },
    },
    chunkSizeWarningLimit: 1200,
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
  }
});
