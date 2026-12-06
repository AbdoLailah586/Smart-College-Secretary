const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { WhatsAppProClient } = require('./whatsappProClient');
const { handleWhatsAppApiRequest } = require('./waApiHandler');

const ROOT_DIR = __dirname;

/**
 * Load key=value pairs from .env without requiring external packages.
 */
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

const START_PORT = Number(process.env.PORT) || 8080;
const IS_CLOUD = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_PROJECT_ID ||
  process.env.RAILWAY_PUBLIC_DOMAIN ||
  process.env.RENDER ||
  process.env.FLY_APP_NAME ||
  process.env.CI
);
const BIND_HOST = process.env.HOST || (IS_CLOUD ? '0.0.0.0' : '127.0.0.1');
const NO_OPEN = process.argv.includes('--no-open') || IS_CLOUD;

const waClient = new WhatsAppProClient({
  baseUrl: process.env.WHATSAPP_PRO_URL || 'https://whatsapp-pro-crm-production-613b.up.railway.app',
  email: process.env.WHATSAPP_PRO_EMAIL || '',
  password: process.env.WHATSAPP_PRO_PASSWORD || '',
});

const sseClients = new Set();

function broadcastSse(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

waClient.on('realtime', ({ event, data }) => {
  broadcastSse(event, data);
});

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.ics': 'text/calendar; charset=utf-8',
};

const BLOCKED_STATIC_FILES = new Set([
  '.env',
  '.env.example',
  '.gitignore',
  'server.js',
  'waapihandler.js',
  'whatsappproclient.js',
  'package.json',
  'vercel.json',
  'run.bat',
]);

function handleSseStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ realtimeConnected: waClient.wsConnected, mode: 'sse' })}\n\n`);
  sseClients.add(res);
  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
      sseClients.delete(res);
    }
  }, 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    sseClients.delete(res);
  });
}

function createAppServer() {
  return http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://localhost');

    if ((req.method || 'GET').toUpperCase() === 'GET' && urlObj.pathname === '/api/wa/stream') {
      handleSseStream(req, res);
      return;
    }

    if (urlObj.pathname.startsWith('/api/wa/')) {
      handleWhatsAppApiRequest(req, res, urlObj, waClient, {
        isServerless: false,
        onLoginSuccess: () => waClient.startRealtimeStream(),
      });
      return;
    }

    const reqPath = decodeURIComponent(urlObj.pathname);
    const relPath = reqPath === '/' ? 'index.html' : reqPath.replace(/^\/+/, '');
    const filePath = path.resolve(ROOT_DIR, relPath);
    const baseLower = path.basename(filePath).toLowerCase();

    if (
      !filePath.startsWith(ROOT_DIR) ||
      baseLower.startsWith('.env') ||
      BLOCKED_STATIC_FILES.has(baseLower) ||
      relPath.toLowerCase().startsWith('api/') ||
      relPath.toLowerCase().startsWith('api\\')
    ) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(filePath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(filePath).pipe(res);
    });
  });
}

function openBrowser(url) {
  if (NO_OPEN) return;
  if (process.platform === 'win32') {
    exec(`start "" "${url}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

function startOnAvailablePort(port) {
  const server = createAppServer();

  server.once('error', (err) => {
    if (!IS_CLOUD && err.code === 'EADDRINUSE' && port < START_PORT + 20) {
      startOnAvailablePort(port + 1);
      return;
    }
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });

  server.listen(port, BIND_HOST, () => {
    const url = `http://localhost:${port}`;
    console.log('=====================================================');
    console.log(' Smart College Secretary + WhatsApp Pro CRM Bridge');
    console.log(` Host/Port:  ${BIND_HOST}:${port}`);
    console.log(` App URL:    ${url}`);
    console.log(` WA Server:  ${waClient.baseUrl}`);
    console.log(` WA Account: ${waClient.email || '(not configured)'}`);
    console.log('=====================================================');
    if (waClient.isConfigured()) {
      waClient.startRealtimeStream();
    }
    openBrowser(url);
  });
}

startOnAvailablePort(START_PORT);
