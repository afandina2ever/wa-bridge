/**
   * WhatsApp Web Bridge Server
   * Uses whatsapp-web.js to connect via QR scan.
   * Listens on WA_BRIDGE_PORT (default 3030).
   * PHP communicates with this server via HTTP.
   * Supports optional Bearer token authentication for external deployments.
   */

  const { Client, LocalAuth } = require('whatsapp-web.js');
  const express = require('express');
  const qrcode  = require('qrcode');
  const app     = express();

  app.use(express.json());

  // ── Optional Token Auth ───────────────────────────────────────────────────────
  // Set WA_BRIDGE_TOKEN env var to require a Bearer token on all requests.
  // Leave unset (or empty) for localhost-only deployments (no auth needed).
  const BRIDGE_TOKEN = process.env.WA_BRIDGE_TOKEN || '';

  if (BRIDGE_TOKEN) {
      app.use((req, res, next) => {
          const auth = req.headers['authorization'] || '';
          if (auth !== 'Bearer ' + BRIDGE_TOKEN) {
              return res.status(401).json({ ok: false, error: 'Unauthorized' });
          }
          next();
      });
      console.log('[WA-Bridge] Token authentication enabled');
  }

  let currentQR     = null;
  let qrDataURL     = null;
  let isReady       = false;
  let clientNumber  = null;
  let lastError     = null;
  let isDestroyed   = false;

  // ── WhatsApp Client ──────────────────────────────────────────────────────────
  const client = new Client({
      authStrategy: new LocalAuth({ dataPath: __dirname + '/.wwebjs_auth' }),
      puppeteer: {
          headless: true,
          args: [
              '--no-sandbox',
              '--disable-setuid-sandbox',
              '--disable-dev-shm-usage',
              '--disable-accelerated-2d-canvas',
              '--no-first-run',
              '--no-zygote',
              '--single-process',
              '--disable-gpu'
          ]
      }
  });

  client.on('qr', async (qr) => {
      currentQR  = qr;
      isReady    = false;
      lastError  = null;
      try {
          qrDataURL = await qrcode.toDataURL(qr, { width: 280, margin: 2 });
      } catch (e) {
          qrDataURL = null;
      }
      console.log('[WA-Bridge] QR code generated — scan with WhatsApp on your phone');
  });

  client.on('ready', async () => {
      isReady   = true;
      currentQR = null;
      qrDataURL = null;
      lastError = null;
      try {
          const info   = client.info;
          clientNumber = info.wid.user;
          console.log('[WA-Bridge] Connected as', clientNumber);
      } catch (e) {
          clientNumber = 'unknown';
      }
  });

  client.on('authenticated', () => {
      console.log('[WA-Bridge] Authenticated successfully');
  });

  client.on('auth_failure', (msg) => {
      lastError = 'Auth failed: ' + msg;
      isReady   = false;
      console.error('[WA-Bridge] Auth failure:', msg);
  });

  client.on('disconnected', (reason) => {
      isReady      = false;
      clientNumber = null;
      lastError    = 'Disconnected: ' + reason;
      console.warn('[WA-Bridge] Disconnected:', reason);
      if (!isDestroyed) {
          setTimeout(() => { try { client.initialize(); } catch(e){} }, 5000);
      }
  });

  client.initialize().catch(e => {
      lastError = e.message;
      console.error('[WA-Bridge] Init error:', e.message);
  });

  // ── Helper: normalise phone number → WhatsApp chat ID ────────────────────────
  function toWAId(phone) {
      let num = phone.replace(/\D/g, '');
      if (num.startsWith('00')) num = num.slice(2);
      if (num.startsWith('0') && num.length <= 11) num = '20' + num.slice(1);
      return num + '@c.us';
  }

  // ── Health check (no auth required) ─────────────────────────────────────────
  app.get('/health', (req, res) => {
      res.json({ ok: true, service: 'wa-bridge' });
  });

  // ── API Routes ───────────────────────────────────────────────────────────────

  app.get('/status', (req, res) => {
      res.json({ ready: isReady, hasQR: !!qrDataURL, number: clientNumber, error: lastError });
  });

  app.get('/qr', (req, res) => {
      if (isReady) return res.json({ ready: true, qr: null });
      res.json({ ready: false, qr: qrDataURL });
  });

  app.post('/send', async (req, res) => {
      if (!isReady) return res.status(503).json({ ok: false, error: 'WhatsApp not connected' });
      const { phone, message } = req.body;
      if (!phone || !message) return res.status(400).json({ ok: false, error: 'phone and message required' });
      try {
          const chatId = toWAId(phone);
          await client.sendMessage(chatId, message);
          res.json({ ok: true, chatId });
      } catch (e) {
          console.error('[WA-Bridge] Send error:', e.message);
          res.status(500).json({ ok: false, error: e.message });
      }
  });

  app.post('/send_bulk', async (req, res) => {
      if (!isReady) return res.status(503).json({ ok: false, error: 'WhatsApp not connected' });
      const { recipients, message, delay_ms } = req.body;
      if (!Array.isArray(recipients) || !message) return res.status(400).json({ ok: false, error: 'recipients[] and message required' });
      const delayMs = Math.max(1000, parseInt(delay_ms) || 2000);
      const results = [];
      for (const r of recipients) {
          const phone = r.phone || r;
          if (!phone) { results.push({ phone, ok: false, error: 'no phone' }); continue; }
          try {
              const chatId = toWAId(String(phone));
              const text   = message.replace(/\{name\}/g, r.name || '');
              await client.sendMessage(chatId, text);
              results.push({ phone, ok: true });
          } catch (e) {
              results.push({ phone, ok: false, error: e.message });
          }
          await new Promise(r => setTimeout(r, delayMs));
      }
      res.json({ ok: true, results });
  });

  app.post('/logout', async (req, res) => {
      try {
          isDestroyed = true;
          await client.logout();
          isReady = false; clientNumber = null; currentQR = null; qrDataURL = null;
          res.json({ ok: true });
      } catch (e) {
          res.status(500).json({ ok: false, error: e.message });
      }
  });

  // ── Start server ─────────────────────────────────────────────────────────────
  const PORT = process.env.WA_BRIDGE_PORT || process.env.PORT || 3030;
  // On localhost: bind to 127.0.0.1. On external hosting: bind to 0.0.0.0.
  const HOST = process.env.WA_BRIDGE_HOST || '127.0.0.1';
  app.listen(PORT, HOST, () => {
      console.log('[WA-Bridge] Listening on http://' + HOST + ':' + PORT);
  });
  