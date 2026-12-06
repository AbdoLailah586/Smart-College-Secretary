const { Readable } = require('stream');

function sendJson(res, statusCode, obj) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(req.body.trim() ? JSON.parse(req.body) : {});
    } catch {
      return Promise.reject(new Error('Invalid JSON payload'));
    }
  }
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Shared WhatsApp Pro CRM REST API router used by both:
 * - Persistent Node.js server (local / Railway) with live Socket.io + SSE
 * - Serverless handler (Vercel) with automatic polling fallback
 */
async function handleWhatsAppApiRequest(req, res, urlObj, waClient, options = {}) {
  const { isServerless = false, onLoginSuccess = null } = options;
  const pathname = urlObj.pathname;
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (method === 'POST' && pathname === '/api/wa/login') {
      const body = await readJsonBody(req);
      const data = await waClient.login({
        baseUrl: body.baseUrl || waClient.baseUrl,
        email: body.email,
        password: body.password,
      });
      if (typeof onLoginSuccess === 'function') onLoginSuccess();
      return sendJson(res, 200, { success: true, user: data.user, serverUrl: waClient.baseUrl });
    }

    if (method === 'GET' && pathname === '/api/wa/overview') {
      const overview = await waClient.getOverview();
      return sendJson(res, 200, {
        success: true,
        ...overview,
        realtimeMode: isServerless ? 'polling' : 'sse',
      });
    }

    if (method === 'GET' && pathname === '/api/wa/status') {
      const status = await waClient.getStatus();
      return sendJson(res, 200, {
        success: true,
        ...status,
        realtimeConnected: waClient.wsConnected,
        realtimeMode: isServerless ? 'polling' : 'sse',
      });
    }

    if (method === 'POST' && pathname === '/api/wa/connect') {
      const data = await waClient.connectWhatsApp();
      return sendJson(res, 200, { success: true, ...data });
    }

    if (method === 'GET' && pathname === '/api/wa/contacts') {
      const search = urlObj.searchParams.get('search') || '';
      const tag = urlObj.searchParams.get('tag') || 'all';
      const data = await waClient.getContacts(search, tag);
      return sendJson(res, 200, data);
    }

    if (method === 'GET' && pathname === '/api/wa/groups') {
      const data = await waClient.getGroups();
      return sendJson(res, 200, data);
    }

    if (method === 'GET' && pathname === '/api/wa/messages') {
      const data = await waClient.getRecentMessages();
      return sendJson(res, 200, { success: true, messages: Array.isArray(data) ? data : (data.messages || []) });
    }

    if (method === 'GET' && pathname === '/api/wa/media') {
      const mediaPath = urlObj.searchParams.get('path') || '';
      if (!mediaPath || !mediaPath.startsWith('/uploads/')) {
        return sendJson(res, 400, { success: false, error: 'Invalid media path' });
      }
      const upstream = await waClient.fetchMediaResponse(mediaPath);
      const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
      const contentDisposition = upstream.headers.get('content-disposition');
      const headers = { 'Content-Type': contentType, 'Cache-Control': 'private, max-age=3600' };
      if (contentDisposition) headers['Content-Disposition'] = contentDisposition;
      res.writeHead(200, headers);
      if (upstream.body) {
        const nodeStream = Readable.fromWeb(upstream.body);
        res.on('close', () => nodeStream.destroy());
        nodeStream.on('error', () => { if (!res.writableEnded) res.end(); });
        nodeStream.pipe(res);
      } else {
        res.end();
      }
      return;
    }

    const contactMatch = pathname.match(/^\/api\/wa\/contacts\/([^/]+)\/(messages|details|send|tag|notes|toggle-bot)$/);
    if (contactMatch) {
      const jid = decodeURIComponent(contactMatch[1]);
      const action = contactMatch[2];

      if (method === 'GET' && action === 'messages') {
        const data = await waClient.getContactMessages(jid);
        return sendJson(res, 200, data);
      }
      if (method === 'GET' && action === 'details') {
        const data = await waClient.getContactDetails(jid);
        return sendJson(res, 200, data);
      }
      if (method === 'POST' && action === 'send') {
        const body = await readJsonBody(req);
        const data = await waClient.sendToContact(jid, body.text, Boolean(body.autoPauseBot));
        return sendJson(res, 200, data);
      }
      if (method === 'POST' && action === 'tag') {
        const body = await readJsonBody(req);
        const data = await waClient.tagContact(jid, body.tag);
        return sendJson(res, 200, data);
      }
      if (method === 'POST' && action === 'notes') {
        const body = await readJsonBody(req);
        const data = await waClient.saveContactNotes(jid, body.notes);
        return sendJson(res, 200, data);
      }
      if (method === 'POST' && action === 'toggle-bot') {
        const body = await readJsonBody(req);
        const data = await waClient.toggleContactBot(jid, body.paused);
        return sendJson(res, 200, data);
      }
    }

    if (method === 'POST' && pathname === '/api/wa/send') {
      const body = await readJsonBody(req);
      const data = await waClient.sendMessage(body.to, body.text);
      return sendJson(res, 200, data);
    }

    if (method === 'POST' && pathname === '/api/wa/voice') {
      const body = await readJsonBody(req);
      const data = await waClient.sendVoiceNote(body.to, body.text, body.lang || 'ar');
      return sendJson(res, 200, data);
    }

    if (method === 'GET' && pathname === '/api/wa/rules') {
      const data = await waClient.getRules();
      return sendJson(res, 200, data);
    }

    if (method === 'POST' && pathname === '/api/wa/rules') {
      const body = await readJsonBody(req);
      const data = await waClient.createRule(body);
      return sendJson(res, 200, data);
    }

    const ruleMatch = pathname.match(/^\/api\/wa\/rules\/([^/]+)$/);
    if (ruleMatch) {
      const id = decodeURIComponent(ruleMatch[1]);
      if (method === 'PUT') {
        const body = await readJsonBody(req);
        const data = await waClient.updateRule(id, body);
        return sendJson(res, 200, data);
      }
      if (method === 'DELETE') {
        const data = await waClient.deleteRule(id);
        return sendJson(res, 200, data);
      }
    }

    if (method === 'POST' && pathname === '/api/wa/bot/toggle') {
      const body = await readJsonBody(req);
      const data = await waClient.toggleGlobalBot(body.enabled);
      return sendJson(res, 200, data);
    }

    return sendJson(res, 404, { success: false, error: 'Unknown WhatsApp API route' });
  } catch (err) {
    const statusCode = err.status || 500;
    return sendJson(res, statusCode, { success: false, error: err.message || 'WhatsApp API error' });
  }
}

module.exports = { handleWhatsAppApiRequest, sendJson };
