const { WhatsAppProClient } = require('../whatsappProClient');
const { handleWhatsAppApiRequest } = require('../waApiHandler');

const waClient = new WhatsAppProClient({
  baseUrl: process.env.WHATSAPP_PRO_URL || 'https://whatsapp-pro-crm-production-613b.up.railway.app',
  email: process.env.WHATSAPP_PRO_EMAIL || '',
  password: process.env.WHATSAPP_PRO_PASSWORD || '',
});

module.exports = async function handler(req, res) {
  const urlObj = new URL(req.url || '/', 'https://vercel.local');
  const routeParam = urlObj.searchParams.get('__wa_route');
  if (routeParam !== null) {
    urlObj.searchParams.delete('__wa_route');
    urlObj.pathname = `/api/wa/${routeParam.replace(/^\/+/, '')}`;
  }

  // Serverless environments do not hold open persistent WebSocket/SSE streams;
  // signal the client to switch cleanly to periodic polling.
  if ((req.method || 'GET').toUpperCase() === 'GET' && urlObj.pathname === '/api/wa/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    });
    res.end(`event: mode\ndata: ${JSON.stringify({ mode: 'polling', realtimeConnected: false })}\n\n`);
    return;
  }

  await handleWhatsAppApiRequest(req, res, urlObj, waClient, { isServerless: true });
};
