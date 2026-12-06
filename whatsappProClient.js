const { EventEmitter } = require('events');

/**
 * Normalize a login identifier: if user passes an Egyptian phone number
 * without a domain (e.g. "01550754005"), convert to "01550754005@whatsapp.pro".
 */
function normalizeAccountEmail(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return '';
  return raw.includes('@') ? raw : `${raw}@whatsapp.pro`;
}

/**
 * Zero-dependency Node.js client + real-time Socket.io v4 WebSocket bridge
 * for the deployed WhatsApp Pro CRM & Automation server.
 */
class WhatsAppProClient extends EventEmitter {
  constructor({ baseUrl, email, password } = {}) {
    super();
    this.baseUrl = String(baseUrl || '').trim().replace(/\/+$/, '');
    this.email = normalizeAccountEmail(email);
    this.password = String(password || '');
    this.token = null;
    this.user = null;
    this.loginPromise = null;

    this.ws = null;
    this.wsConnected = false;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  configure({ baseUrl, email, password }) {
    if (baseUrl !== undefined) this.baseUrl = String(baseUrl).trim().replace(/\/+$/, '');
    if (email !== undefined) this.email = normalizeAccountEmail(email);
    if (password !== undefined) this.password = String(password);
    this.token = null;
    this.user = null;
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.email && this.password);
  }

  async login({ baseUrl, email, password } = {}) {
    if (baseUrl || email || password) {
      this.configure({
        baseUrl: baseUrl ?? this.baseUrl,
        email: email ?? this.email,
        password: password ?? this.password,
      });
    }

    if (!this.isConfigured()) {
      throw new Error('WhatsApp Pro server URL, email, and password are required');
    }

    if (this.loginPromise) return this.loginPromise;

    this.loginPromise = (async () => {
      const res = await fetch(`${this.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: this.email, password: this.password }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.token) {
        throw new Error(data.error || `Login failed (${res.status})`);
      }

      this.token = data.token;
      this.user = data.user || null;
      return data;
    })();

    try {
      return await this.loginPromise;
    } finally {
      this.loginPromise = null;
    }
  }

  async ensureToken() {
    if (!this.token) {
      await this.login();
    }
    return this.token;
  }

  async request(path, options = {}, _retried = false) {
    await this.ensureToken();

    const headers = {
      ...(options.headers || {}),
      Authorization: `Bearer ${this.token}`,
    };

    const res = await fetch(`${this.baseUrl}${path}`, { ...options, headers });

    if (res.status === 401 && !_retried) {
      this.token = null;
      await this.login();
      return this.request(path, options, true);
    }

    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }

    if (!res.ok) {
      const err = new Error(data.error || `Request ${path} failed (${res.status})`);
      err.status = res.status;
      err.payload = data;
      throw err;
    }

    return data;
  }

  async fetchMediaResponse(mediaPath) {
    await this.ensureToken();
    const safePath = mediaPath.startsWith('/') ? mediaPath : `/${mediaPath}`;
    let res = await fetch(`${this.baseUrl}${safePath}`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    if (res.status === 401) {
      this.token = null;
      await this.ensureToken();
      res = await fetch(`${this.baseUrl}${safePath}`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
    }
    if (!res.ok) {
      throw new Error(`Media fetch failed (${res.status})`);
    }
    return res;
  }

  // --- Auth & Session ---
  getMe() {
    return this.request('/api/auth/me');
  }

  getStatus() {
    return this.request('/api/status');
  }

  connectWhatsApp() {
    return this.request('/api/connect', { method: 'POST' });
  }

  // --- Contacts, Groups, Inbox & Messages ---
  getContacts(search = '', tag = 'all') {
    const qs = new URLSearchParams();
    if (search) qs.set('search', search);
    if (tag) qs.set('tag', tag);
    return this.request(`/api/contacts?${qs.toString()}`);
  }

  getGroups() {
    return this.request('/api/groups');
  }

  getRecentMessages() {
    return this.request('/api/messages');
  }

  getContactMessages(jid) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/messages`);
  }

  getContactDetails(jid) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/details`);
  }

  async getOverview() {
    const [meRes, statusRes, contactsRes, groupsRes, messagesRes, rulesRes] = await Promise.all([
      this.getMe().catch(() => ({ user: this.user })),
      this.getStatus(),
      this.getContacts('', 'all').catch(() => ({ contacts: [] })),
      this.getGroups().catch(() => ({ groups: [] })),
      this.getRecentMessages().catch(() => []),
      this.getRules().catch(() => ({ botEnabled: false, rules: [] })),
    ]);

    const allContacts = Array.isArray(contactsRes.contacts)
      ? contactsRes.contacts
      : Array.isArray(contactsRes)
        ? contactsRes
        : [];

    const explicitGroups = Array.isArray(groupsRes.groups)
      ? groupsRes.groups
      : Array.isArray(groupsRes)
        ? groupsRes
        : [];

    const contactGroups = allContacts.filter((c) => Boolean(c.is_group) || String(c.jid || '').endsWith('@g.us'));
    const groupMap = new Map();
    [...explicitGroups, ...contactGroups].forEach((g) => {
      const jid = g.jid || g.id;
      if (jid) {
        groupMap.set(jid, { ...(groupMap.get(jid) || {}), ...g, jid, is_group: 1 });
      }
    });

    const sortByRecent = (a, b) =>
      Number(b.last_message_time || b.creation || 0) - Number(a.last_message_time || a.creation || 0);

    const groups = [...groupMap.values()].sort(sortByRecent);
    const inbox = allContacts
      .filter((c) => !c.is_group && !String(c.jid || '').endsWith('@g.us'))
      .sort(sortByRecent);
    const recentMessages = Array.isArray(messagesRes)
      ? messagesRes
      : Array.isArray(messagesRes.messages)
        ? messagesRes.messages
        : [];

    return {
      serverUrl: this.baseUrl,
      account: meRes.user || this.user,
      session: statusRes,
      realtimeConnected: this.wsConnected,
      groups,
      inbox,
      recentMessages,
      botEnabled: Boolean(rulesRes.botEnabled),
      rules: Array.isArray(rulesRes.rules) ? rulesRes.rules : [],
    };
  }

  // --- Messaging & Media ---
  sendMessage(to, text) {
    return this.request('/api/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, text }),
    });
  }

  sendToContact(jid, text, autoPauseBot = false) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, autoPauseBot }),
    });
  }

  sendVoiceNote(to, text, lang = 'ar') {
    return this.request('/api/tools/voice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, text, lang }),
    });
  }

  sendMedia(jid, buffer, filename = 'attachment.png', caption = '', mimeType = 'image/png') {
    const form = new FormData();
    form.append('image', new Blob([buffer], { type: mimeType }), filename);
    if (caption) form.append('caption', caption);
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/send-media`, {
      method: 'POST',
      body: form,
    });
  }

  // --- CRM Actions & Rules ---
  tagContact(jid, tag) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/tag`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag }),
    });
  }

  saveContactNotes(jid, notes) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notes }),
    });
  }

  toggleContactBot(jid, paused) {
    return this.request(`/api/contacts/${encodeURIComponent(jid)}/toggle-bot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paused: Boolean(paused) }),
    });
  }

  getRules() {
    return this.request('/api/rules');
  }

  createRule(rule) {
    return this.request('/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    });
  }

  updateRule(id, rule) {
    return this.request(`/api/rules/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    });
  }

  deleteRule(id) {
    return this.request(`/api/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  toggleGlobalBot(enabled) {
    return this.request('/api/bot/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: Boolean(enabled) }),
    });
  }

  // --- Real-Time Engine.IO v4 / Socket.io v4 WebSocket Client ---
  async startRealtimeStream() {
    this.stopRealtimeStream();
    if (!this.isConfigured() || typeof WebSocket === 'undefined') return;

    try {
      await this.ensureToken();
    } catch {
      this.scheduleReconnect();
      return;
    }

    const wsBase = this.baseUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
    const wsUrl = `${wsBase}/socket.io/?EIO=4&transport=websocket`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('message', (event) => {
        const raw = String(event.data || '');
        if (raw === '2') {
          if (ws.readyState === WebSocket.OPEN) ws.send('3');
          return;
        }
        if (raw.startsWith('0')) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send('40' + JSON.stringify({ token: this.token }));
          }
          return;
        }
        if (raw.startsWith('40')) {
          this.wsConnected = true;
          this.reconnectAttempt = 0;
          this.emit('realtime', { event: 'realtime_connected', data: { connected: true } });
          return;
        }
        if (raw.startsWith('41') || raw.startsWith('44')) {
          // Server closed namespace or rejected auth -> refresh token and reconnect
          this.wsConnected = false;
          this.token = null;
          ws.close();
          return;
        }
        if (raw.startsWith('42')) {
          try {
            const parsed = JSON.parse(raw.slice(2));
            if (Array.isArray(parsed) && parsed.length >= 1) {
              const [eventName, payload] = parsed;
              this.emit(eventName, payload);
              this.emit('realtime', { event: eventName, data: payload });
            }
          } catch {
            // Ignore malformed Socket.io frames
          }
        }
      });

      ws.addEventListener('close', () => {
        this.wsConnected = false;
        this.emit('realtime', { event: 'realtime_disconnected', data: { connected: false } });
        this.scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        this.wsConnected = false;
      });
    } catch {
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = Math.min(30000, 2000 * Math.pow(1.5, this.reconnectAttempt));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.startRealtimeStream();
    }, delay);
  }

  stopRealtimeStream() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.wsConnected = false;
  }
}

module.exports = { WhatsAppProClient, normalizeAccountEmail };
