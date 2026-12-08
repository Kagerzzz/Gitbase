import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env.local (or .env) if present
for (const envFile of ['.env.local', '.env']) {
  const envPath = path.join(__dirname, envFile);
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

const { default: apiHandler } = await import('./api/api.js');

const PORT = Number(process.env.PORT || 3001);
const INDEX_PATH = path.join(__dirname, 'index.html');

let cachedIndexMtime = 0;
let cachedIndexRaw = null;
let cachedIndexGzip = null;

function getIndexBuffers() {
  const stat = fs.statSync(INDEX_PATH);
  if (!cachedIndexRaw || stat.mtimeMs !== cachedIndexMtime) {
    cachedIndexRaw = fs.readFileSync(INDEX_PATH);
    cachedIndexGzip = zlib.gzipSync(cachedIndexRaw, { level: 6 });
    cachedIndexMtime = stat.mtimeMs;
  }
  return { raw: cachedIndexRaw, gzip: cachedIndexGzip };
}

function acceptsGzip(req) {
  return String(req.headers['accept-encoding'] || '').includes('gzip');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = url.pathname;

  if (pathname === '/api/api' || pathname === '/api.php') {
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (payload) => {
      const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      if (!res.getHeader('Content-Type')) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
      }
      if (acceptsGzip(req) && jsonBuf.length > 1024) {
        const gz = zlib.gzipSync(jsonBuf, { level: 6 });
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Content-Length', gz.length);
        res.end(gz);
      } else {
        res.setHeader('Content-Length', jsonBuf.length);
        res.end(jsonBuf);
      }
    };
    try {
      await apiHandler(req, res);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
    }
    return;
  }

  // SPA / static rewrite matching vercel.json (cached + gzipped)
  const { raw, gzip } = getIndexBuffers();
  if (acceptsGzip(req)) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': gzip.length
    });
    res.end(gzip);
  } else {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': raw.length
    });
    res.end(raw);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`GitBase local server (real Supabase, gzip) running at http://127.0.0.1:${PORT}`);
  console.log(`Supabase URL: ${process.env.SUPABASE_URL || '(missing)'}`);
});
