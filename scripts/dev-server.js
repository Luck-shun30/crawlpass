// scripts/dev-server.js — local static + API server for development.
// Usage: node scripts/dev-server.js [port]
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.argv[2] || process.env.PORT || 4173);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.md': 'text/markdown; charset=utf-8',
};

const routes = {
  '/api/scan': (await import('../api/scan.js')).default,
  '/api/lead': (await import('../api/lead.js')).default,
  '/api/report': (await import('../api/report.js')).default,
  '/api/checkout': (await import('../api/checkout.js')).default,
  '/api/order': (await import('../api/order.js')).default,
  '/api/revenuecat/webhook': (await import('../api/revenuecat/webhook.js')).default,
};

async function readRawBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > 300_000) throw new Error('Body too large');
    chunks.push(c);
  }
  return chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
    const api = routes[url.pathname];
    if (api && typeof api.fetch === 'function') {
      // Web-standard handler (e.g. RevenueCat webhook): pass a Request with the raw body.
      const hasBody = !['GET', 'HEAD'].includes(req.method || 'GET');
      const rawBody = hasBody ? await readRawBody(req) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const webRequest = new Request(url.toString(), {
        method: req.method,
        headers,
        body: rawBody && rawBody.length ? rawBody : undefined,
      });
      const webResponse = await api.fetch(webRequest);
      res.statusCode = webResponse.status;
      webResponse.headers.forEach((value, key) => res.setHeader(key, value));
      res.end(Buffer.from(await webResponse.arrayBuffer()));
      return;
    }
    if (api) {
      req.query = Object.fromEntries(url.searchParams.entries());
      if (req.method === 'POST') {
        // Keep the raw bytes (webhook HMAC) and the old parsed-body behavior for other routes.
        const raw = await readRawBody(req);
        req.rawBody = raw;
        if (raw.length) {
          const text = raw.toString('utf8');
          try { req.body = JSON.parse(text); } catch { req.body = text; }
        }
      }
      // Minimal res helpers compatible with Vercel-style handlers.
      res.status = (code) => { res.statusCode = code; return res; };
      res.json = (obj) => { res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); return res; };
      await api(req, res);
      if (!res.writableEnded) res.end();
      return;
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/r' || rel === '/r/') rel = '/r/index.html';
    if (!path.extname(rel)) {
      // Mirror Vercel cleanUrls: /bot -> bot.html, /guide/ -> guide/index.html
      const htmlCandidate = path.join(PUBLIC_DIR, path.normalize(rel.replace(/\/$/, '') + '.html'));
      const isFile = await stat(htmlCandidate).then((s) => s.isFile()).catch(() => false);
      rel = isFile ? rel.replace(/\/$/, '') + '.html' : rel.replace(/\/$/, '') + '/index.html';
    }
    const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
    if (!filePath.startsWith(PUBLIC_DIR)) { res.statusCode = 403; return res.end('Forbidden'); }
    const data = await readFile(filePath);
    res.statusCode = 200;
    res.setHeader('Content-Type', MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
    res.end(data);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      res.statusCode = 404;
      res.setHeader('Content-Type', MIME['.html']);
      try {
        res.end(await readFile(path.join(PUBLIC_DIR, '404.html')));
      } catch {
        res.end('Not found');
      }
      return;
    }
    console.error(err);
    res.statusCode = 500;
    res.end('Server error');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`CrawlPass dev server: http://127.0.0.1:${PORT}`);
});
