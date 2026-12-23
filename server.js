// Server for the VIP join page.
//  - Serves the pages (/join, /conversions) and static assets (/assets/*).
//  - POST /api/join-link   : creates a one-use Telegram invite link for each click.
//  - POST /telegram/webhook: Telegram tells us when someone joins the channel through
//                            one of those links; only then we send a "Subscribe" event
//                            to the Meta Conversions API.
//  - POST /api/conversions : generic Conversions API forwarder (used by /conversions).
//
// Env (never put these in the HTML):
//   PIXEL_ID, ACCESS_TOKEN                  Meta
//   TELEGRAM_BOT_TOKEN                      bot token from @BotFather
//   CHANNEL_ID                              channel id, e.g. -1001234567890
//   TELEGRAM_WEBHOOK_SECRET                 any random string (checked on each webhook call)
//   TELEGRAM_URL                            fallback link if link creation fails
//   TEST_EVENT_CODE (optional), PORT (optional), GRAPH_API_VERSION (optional)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PIXEL_ID = process.env.PIXEL_ID || '1501125405563837';
const ACCESS_TOKEN = process.env.ACCESS_TOKEN;
const TEST_EVENT_CODE = process.env.TEST_EVENT_CODE;
const API_VERSION = process.env.GRAPH_API_VERSION || 'v21.0';
// Overridable only for local testing with mock servers.
const META_API_BASE = process.env.META_API_BASE || 'https://graph.facebook.com';
const TELEGRAM_API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHANNEL_ID = process.env.CHANNEL_ID;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const TELEGRAM_URL = process.env.TELEGRAM_URL || 'https://t.me/+rxtpGFkGp2FmODk1';

const ALLOWED_EVENTS = new Set(['PageView', 'ViewContent', 'Lead', 'AddToCart', 'InitiateCheckout', 'Purchase', 'CompleteRegistration', 'Subscribe']);

// Pending invite links: invite_link URL -> click data. Entries expire after 7 days.
// In-memory: pending links are lost if the server restarts.
const pendingLinks = new Map();
const LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// Meta requires SHA-256 hashing of personal identifiers (lowercased, trimmed).
const sha256 = (value) =>
  crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  return (fwd ? fwd.split(',')[0] : req.socket.remoteAddress || '').trim();
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

// Sends one event to the Meta Conversions API. Returns the parsed response.
async function sendToMeta(event) {
  if (!ACCESS_TOKEN) throw new Error('ACCESS_TOKEN is not set');
  const payload = { data: [event] };
  if (TEST_EVENT_CODE) payload.test_event_code = TEST_EVENT_CODE;
  const upstream = await fetch(
    `${META_API_BASE}/${API_VERSION}/${PIXEL_ID}/events?access_token=${encodeURIComponent(ACCESS_TOKEN)}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
  );
  const result = await upstream.json();
  if (!upstream.ok) throw Object.assign(new Error('Conversions API rejected the event'), { details: result });
  return result;
}

// Browser-side Pixel forwarder (kept for /conversions).
async function handleConversion(req, res) {
  if (!PIXEL_ID || !ACCESS_TOKEN) {
    return sendJson(res, 500, { error: 'Server missing PIXEL_ID or ACCESS_TOKEN' });
  }
  let input;
  try {
    input = JSON.parse(await readBody(req));
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  const eventName = input.event_name;
  if (!ALLOWED_EVENTS.has(eventName) || eventName === 'Subscribe') {
    return sendJson(res, 400, { error: `Unsupported event_name: ${eventName}` });
  }
  const userData = { client_ip_address: clientIp(req), client_user_agent: req.headers['user-agent'] || '' };
  if (input.fbp) userData.fbp = input.fbp;
  if (input.fbc) userData.fbc = input.fbc;
  if (input.email) userData.em = [sha256(input.email)];
  if (input.phone) userData.ph = [sha256(String(input.phone).replace(/\D/g, ''))];
  if (input.first_name) userData.fn = [sha256(input.first_name)];
  if (input.last_name) userData.ln = [sha256(input.last_name)];

  const event = {
    event_name: eventName,
    event_time: Math.floor(Date.now() / 1000),
    event_id: String(input.event_id || crypto.randomUUID()),
    action_source: 'website',
    event_source_url: input.event_source_url || '',
    user_data: userData,
  };
  if (input.custom_data && typeof input.custom_data === 'object') event.custom_data = input.custom_data;

  try {
    const result = await sendToMeta(event);
    return sendJson(res, 200, { ok: true, event_id: event.event_id, events_received: result.events_received });
  } catch (err) {
    console.error('Conversions API error:', err.message, err.details || '');
    return sendJson(res, 502, { error: 'Could not send event' });
  }
}

// Creates a one-use invite link for this click and remembers the click's data.
async function handleJoinLink(req, res) {
  if (!TELEGRAM_BOT_TOKEN || !CHANNEL_ID) {
    return sendJson(res, 500, { error: 'Server missing TELEGRAM_BOT_TOKEN or CHANNEL_ID', url: TELEGRAM_URL });
  }
  let input;
  try {
    input = JSON.parse(await readBody(req, 4 * 1024));
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  const clickId = String(input.event_id || crypto.randomUUID()).slice(0, 64);
  try {
    const tg = await fetch(`${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}/createChatInviteLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: CHANNEL_ID,
        name: clickId.slice(0, 32),
        member_limit: 1,
        expire_date: Math.floor((Date.now() + LINK_TTL_MS) / 1000),
      }),
    });
    const data = await tg.json();
    if (!data.ok || !data.result || !data.result.invite_link) {
      console.error('createChatInviteLink failed:', data);
      return sendJson(res, 502, { error: 'Could not create invite link', url: TELEGRAM_URL });
    }
    const url = data.result.invite_link;
    pendingLinks.set(url, {
      clickId,
      fbp: input.fbp || undefined,
      fbc: input.fbc || undefined,
      ip: clientIp(req),
      ua: req.headers['user-agent'] || '',
      sourceUrl: input.event_source_url || '',
      createdAt: Date.now(),
    });
    return sendJson(res, 200, { url });
  } catch (err) {
    console.error('Telegram request failed:', err.message);
    return sendJson(res, 502, { error: 'Telegram not reachable', url: TELEGRAM_URL });
  }
}

// Telegram calls this when a member's status in the channel changes (needs chat_member updates enabled).
async function handleTelegramWebhook(req, res) {
  if (!TELEGRAM_WEBHOOK_SECRET || req.headers['x-telegram-bot-api-secret-token'] !== TELEGRAM_WEBHOOK_SECRET) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }
  let update;
  try {
    update = JSON.parse(await readBody(req, 256 * 1024));
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON body' });
  }
  sendJson(res, 200, { ok: true }); // acknowledge quickly; processing below

  const cm = update.chat_member;
  if (!cm || String(cm.chat.id) !== String(CHANNEL_ID)) return;

  const joined = ['member', 'administrator', 'creator', 'restricted'].includes(cm.new_chat_member.status)
    && !['member', 'administrator', 'creator', 'restricted'].includes(cm.old_chat_member.status);
  const linkUrl = cm.invite_link && cm.invite_link.invite_link;
  if (!joined || !linkUrl) return;

  const click = pendingLinks.get(linkUrl);
  if (!click) return; // not one of our links, or already counted
  pendingLinks.delete(linkUrl); // count each click once

  const userData = { client_ip_address: click.ip, client_user_agent: click.ua };
  if (click.fbp) userData.fbp = click.fbp;
  if (click.fbc) userData.fbc = click.fbc;

  const event = {
    event_name: 'Subscribe',
    event_time: Math.floor(Date.now() / 1000),
    event_id: crypto.randomUUID(),
    action_source: 'website',
    event_source_url: click.sourceUrl,
    user_data: userData,
    custom_data: { channel_joined: true, click_id: click.clickId },
  };
  try {
    await sendToMeta(event);
    console.log('Subscribe sent for click', click.clickId);
  } catch (err) {
    console.error('Subscribe failed:', err.message, err.details || '');
  }
}

// Drop expired pending links so memory does not grow forever.
setInterval(() => {
  const cutoff = Date.now() - LINK_TTL_MS;
  for (const [url, c] of pendingLinks) if (c.createdAt < cutoff) pendingLinks.delete(url);
}, 60 * 60 * 1000).unref();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'POST' && url.pathname === '/api/conversions') return handleConversion(req, res);
  if (req.method === 'POST' && url.pathname === '/api/join-link') return handleJoinLink(req, res);
  if (req.method === 'POST' && url.pathname === '/telegram/webhook') return handleTelegramWebhook(req, res);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/conversions')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
      .replace(/__PIXEL_ID__/g, PIXEL_ID || 'YOUR_PIXEL_ID');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
    const types = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
    const file = path.normalize(path.join(__dirname, 'public', url.pathname));
    const type = types[path.extname(file)];
    if (type && file.startsWith(path.join(__dirname, 'public', 'assets') + path.sep) && fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': type });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }

  if (req.method === 'GET' && url.pathname === '/join') {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'join.html'), 'utf8')
      .replace(/__PIXEL_ID__/g, PIXEL_ID || 'YOUR_PIXEL_ID')
      .replace(/__TELEGRAM_URL__/g, TELEGRAM_URL);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`Join page: http://localhost:${PORT}/join`);
  if (!ACCESS_TOKEN) console.warn('Warning: ACCESS_TOKEN not set; Subscribe events will fail.');
  if (!TELEGRAM_BOT_TOKEN || !CHANNEL_ID) console.warn('Warning: TELEGRAM_BOT_TOKEN or CHANNEL_ID not set; join links will use the fallback URL.');
  if (!TELEGRAM_WEBHOOK_SECRET) console.warn('Warning: TELEGRAM_WEBHOOK_SECRET not set; webhook calls will be rejected.');
});
