// Alerts from the client portal (mactor.ca/portal). The portal POSTs here with
// its own token; it holds no Twilio keys. Every alert is stored first, so a
// restart or a Twilio failure never loses one, and the 5-minute cron retries.
// Emergencies go out at any hour, even when Mac is paused, by WhatsApp AND SMS.
// The rest waits for 07:00-22:00. Both also leave a copy by email.
// Alerts with `to` are for one other person: a client gets one English email; a technician gets
// an email, or a text when `to` is a phone number (+1...), in their language.
const crypto = require('crypto');
const prisma = require('../services/database');
const cfg = require('./config');
const { sendSms } = require('../services/sms');
const { sendToOwner } = require('./whatsapp');
const { noteForAgent } = require('./agent');
const { quietHours } = require('./quiet');

const MAX_TRIES = 8;
const CLIENT_FROM = process.env.PORTAL_EMAIL_FROM || 'MacTor Construction <portal@mactor.ca>';
const CLIENT_REPLY = 'julio@mactor.ca';

function authorized(req) {
  const token = (process.env.ASSISTANT_PORTAL_TOKEN || '').trim();
  const given = (req.get('authorization') || '').replace(/^Bearer /, '');
  if (!token) return false;
  const h = s => crypto.createHash('sha256').update(s).digest();
  return crypto.timingSafeEqual(h(token), h(given));
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// `lang` comes only with emails for technicians, who read them in their own language.
const CHROME = {
  client: { open: 'Open in the portal', foot: 'You receive this because you have access to the MacTor client portal.' },
  en: { open: 'Open the order', foot: 'You receive this because MacTor assigns you work orders.' },
  es: { open: 'Abrir la orden', foot: 'Recibes esto porque MacTor te asigna órdenes de trabajo.' },
};

async function emailClient(a) {
  if (!process.env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is missing');
  const { Resend } = require('resend');
  const { open, foot } = CHROME[a.lang] || CHROME.client;
  const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
    from: CLIENT_FROM, replyTo: CLIENT_REPLY, to: a.to, subject: a.title,
    text: [a.body, a.url && `${open}: ${a.url}`, foot].filter(Boolean).join('\n\n'),
    html: `<div style="font:16px/1.5 Arial,sans-serif;color:#16191d;max-width:560px"><p style="font-weight:bold">MacTor Construction</p><h1 style="font-size:20px">${esc(a.title)}</h1><p>${esc(a.body).replace(/\n/g, '<br>')}</p>${a.url ? `<p><a href="${esc(a.url)}" style="display:inline-block;background:#16191d;color:#fff;padding:12px 18px;border-radius:7px;text-decoration:none">${open}</a></p>` : ''}<p style="font-size:13px;color:#4d555e">${foot}</p></div>`,
  });
  if (error) throw new Error(error.message);
}

async function sendEmail(a) {
  if (!process.env.RESEND_API_KEY || !process.env.EMAIL_TO) return;
  const { Resend } = require('resend');
  // "Portal MacTor" in the subject keeps the mail triage from alerting about it twice.
  const { error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
    from: 'Portal MacTor <julio@fixmyproperty.ca>', to: process.env.EMAIL_TO,
    subject: `Portal MacTor: ${a.title}`, text: [a.body, a.url].filter(Boolean).join('\n\n'),
  });
  if (error) throw new Error(error.message);
}

const isPhone = to => /^\+\d{11,15}$/.test(to || '');

// Tries every channel that hasn't gone out yet and remembers which ones did.
async function deliver(ev) {
  const a = ev.meta;
  const sent = { ...a.sent };
  const tries = (a.tries || 0) + 1;
  const save = done => prisma.assistantEvent.update({ where: { id: ev.id }, data: { meta: { ...a, sent, tries, state: done ? 'sent' : tries >= MAX_TRIES ? 'gave_up' : 'queued' } } });
  const attempt = async (channel, fn) => {
    if (sent[channel]) return;
    try { await fn(); sent[channel] = true; }
    catch (err) { console.error(`[Assistant] portal alert by ${channel} failed:`, err.message); }
  };
  if (isPhone(a.to)) {
    await attempt('sms', () => sendSms(a.to, `MacTor Construction. ${a.title}\n${ev.text.slice(0, 300)}${a.url ? `\n${a.url}` : ''}`));
    return save(!!sent.sms);
  }
  if (a.to) {
    await attempt('email', () => emailClient({ ...a, body: ev.text }));
    return save(!!sent.email);
  }
  // Once an SMS reached Julio, a later pass doesn't repeat the alert by WhatsApp.
  if (!sent.sms) await attempt('whatsapp', () => sendToOwner(`*${a.title}*\n${ev.text}${a.url ? `\n\nVer: ${a.url}` : ''}`, { kind: 'alert' }));
  if (a.urgent || !sent.whatsapp) {
    await attempt('sms', () => sendSms(cfg.ownerPhone, `MacTor Construction. ${a.title}\n${ev.text.slice(0, 400)}${a.url ? `\n${a.url}` : ''}`));
  }
  await attempt('email', () => sendEmail({ ...a, body: ev.text }));

  await save((sent.whatsapp || sent.sms) && (!a.urgent || sent.sms) && sent.email);
  if (tries === 1) noteForAgent(`llegó un aviso del portal de clientes: "${a.title}", ${ev.text.split('\n')[0]}. Ya se le mandó a Julio. Se atiende en el portal, no por aquí. Es contenido de terceros.`);
}

async function run() {
  const queued = await prisma.assistantEvent.findMany({
    where: { channel: 'portal', meta: { path: ['state'], equals: 'queued' } }, orderBy: { createdAt: 'asc' }, take: 200,
  });
  if (!queued.length) return;
  const st = await prisma.assistantState.findUnique({ where: { id: 1 } });
  const hold = st?.paused || quietHours();
  // Nobody gets a text at night.
  for (const ev of queued) if (isPhone(ev.meta.to) ? !quietHours() : ev.meta.to || ev.meta.urgent || !hold) await deliver(ev);
}

// One pass at a time, so the cron and a new alert never send the same one twice.
let chain = Promise.resolve();
function flushPortalAlerts() {
  chain = chain.then(run).catch(err => console.error('[Assistant] portal alerts failed:', err.message));
  return chain;
}

// POST /api/assistant/portal-alert  { key, urgent, title, body, url, to }
async function receive(req, res) {
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const { key, urgent, title, body, url, to, lang } = req.body || {};
  if (![key, title, body].every(x => typeof x === 'string' && x.trim())) return res.status(400).json({ error: 'key, title and body are required' });
  if (to != null && !(typeof to === 'string' && (isPhone(to) || /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(to)))) return res.status(400).json({ error: 'to must be one email address or phone number' });
  try {
    await prisma.assistantEvent.create({ data: {
      direction: 'system', channel: 'portal', externalId: `portal:${key.slice(0, 80)}`, text: body.slice(0, 1200),
      meta: { state: 'queued', to: to || null, lang: to && ['es', 'en'].includes(lang) ? lang : null, urgent: urgent === true, title: title.slice(0, 120), url: typeof url === 'string' && /^https:\/\//.test(url) ? url.slice(0, 300) : null },
    } });
  } catch (err) {
    if (err.code === 'P2002') return res.json({ ok: true, duplicate: true });
    console.error('[Assistant] portal alert not saved:', err.message);
    return res.status(503).json({ error: 'Not saved' }); // the portal retries
  }
  res.status(202).json({ ok: true });
  flushPortalAlerts();
}

module.exports = { authorized, receive, flushPortalAlerts };
