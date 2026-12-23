// Monthly draft from the client portal: plan fee, extra hours and materials.
// It only ever creates a DRAFT, through the same route as the "new invoice"
// button; Julio reviews it and sends it himself from /invoices.
// Quotations of the portal come here too, as estimates. The client gets and answers them in the
// portal, so nothing is emailed: the estimate is only marked as sent, and later as approved.
const prisma = require('../services/database');
const { authorized } = require('./portal');
const { selfApi } = require('./actions');

const amount = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 1000000;
const validLine = l => l && typeof l.description === 'string' && l.description.trim() && [l.rate, l.qty, l.amount].every(amount);
const answer = inv => ({ number: inv.invoiceNumber, url: `https://inspector.fixmyproperty.ca/invoices/${inv.id}` });

async function create({ key, nickname, client, lineItems, type, notes }) {
  const externalId = `portal-invoice:${key}`;
  const before = await prisma.assistantEvent.findUnique({ where: { externalId } });
  if (before?.meta?.number) return { number: before.meta.number, url: before.meta.url };
  if (!before) await prisma.assistantEvent.create({ data: { direction: 'system', channel: 'portal-invoice', externalId, text: nickname, meta: { state: 'started' } } });
  // A restart right after creating it: the draft is already there, under its internal label.
  let inv = before && await prisma.invoice.findFirst({ where: { nickname, type } });
  if (!inv) {
    // Name, company and address exactly as in the last invoice to that email.
    const last = await prisma.invoice.findFirst({ where: { clientEmail: { equals: client.email, mode: 'insensitive' }, type: { in: ['invoice', 'estimate'] } }, orderBy: { invoiceDate: 'desc' } });
    inv = await selfApi('POST', '/api/invoices', {
      type, nickname, lineItems, notes, hstEnabled: true,
      clientName: last?.clientName || client.name, companyName: last?.companyName || undefined, clientEmail: last?.clientEmail || client.email,
      clientPhone: last?.clientPhone || client.phone || undefined, clientAddress: last?.clientAddress || undefined,
    });
  }
  if (type === 'estimate') await prisma.invoice.updateMany({ where: { id: inv.id, status: 'draft' }, data: { status: 'sent', sentAt: new Date() } });
  const done = answer(inv);
  await prisma.assistantEvent.update({ where: { externalId }, data: { meta: { state: 'done', ...done } } });
  return done;
}

// Once approved, /invoices offers "Convertir a factura".
const approve = number => prisma.invoice.updateMany({ where: { invoiceNumber: number, type: 'estimate', status: { in: ['draft', 'sent'] } }, data: { status: 'approved' } });

// One at a time, so the same month asked twice never makes two drafts.
let chain = Promise.resolve();

// POST /api/assistant/portal-invoice  { key, nickname, client: { name, email, phone }, lineItems, type: 'invoice' | 'estimate', notes, approved }
async function receive(req, res) {
  if (!authorized(req)) return res.status(401).json({ error: 'Unauthorized' });
  const { key, nickname, client, lineItems, type = 'invoice', notes, approved } = req.body || {};
  if (!['invoice', 'estimate'].includes(type)) return res.status(400).json({ error: 'type is not valid' });
  if (![key, nickname, client?.name, client?.email].every(x => typeof x === 'string' && x.trim())) return res.status(400).json({ error: 'key, nickname and client are required' });
  if (!Array.isArray(lineItems) || !lineItems.length || lineItems.length > 100 || !lineItems.every(validLine)) return res.status(400).json({ error: 'lineItems are not valid' });
  const lines = lineItems.map(l => ({ description: l.description.slice(0, 1000), rate: l.rate, qty: l.qty, amount: l.amount }));
  const job = chain.then(() => create({ key: key.slice(0, 80), nickname: nickname.slice(0, 160), client, lineItems: lines, type, notes: typeof notes === 'string' ? notes.slice(0, 2500) : undefined }))
    .then(async done => { if (type === 'estimate' && approved === true) await approve(done.number); return done; });
  chain = job.catch(() => {});
  try { res.json(await job); }
  catch (err) {
    console.error('[Assistant] portal invoice failed:', err.message);
    res.status(503).json({ error: 'Not created' }); // the portal retries the next day
  }
}

module.exports = { receive };
