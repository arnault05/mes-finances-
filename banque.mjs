// Connexion ING / BNP / Trade Republic via Enable Banking. Tourne uniquement sur ton ordinateur.
// Aucune dépendance. Lancer : node banque.mjs
import http from 'node:http';
import { createPrivateKey, createHash, randomUUID, sign } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const PORT = 8787, ORIGIN = `http://localhost:${PORT}`;
const API = process.env.MF_TEST_API || 'https://api.enablebanking.com';
const RETOUR = 'https://arnault05.github.io/mes-finances-/retour-banque.html';
const ICI = dirname(fileURLToPath(import.meta.url));
const DIR = process.env.MF_TEST_DIR || join(homedir(), '.mes-finances');
const CONF = join(DIR, 'connexion.json');
const DAY = 864e5, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

let conf = { appId: null, key: null, sessions: {} };
if (existsSync(CONF)) conf = JSON.parse(readFileSync(CONF, 'utf8'));
function saveConf() {
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONF, JSON.stringify(conf), { mode: 0o600 });
  try { chmodSync(CONF, 0o600); } catch {}
}
class Err extends Error {}
const isoDay = t => new Date(t).toISOString().slice(0, 10);

/* ---------- Enable Banking ---------- */
function jwt() {
  const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'), iat = Math.floor(Date.now() / 1000);
  const s = b({ typ: 'JWT', alg: 'RS256', kid: conf.appId }) + '.' + b({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 3600 });
  return s + '.' + sign('RSA-SHA256', Buffer.from(s), conf.key).toString('base64url');
}
async function eb(method, path, body) {
  if (!conf.key) throw new Err('Ajoute d’abord ta clé Enable Banking.');
  let r;
  try {
    r = await fetch(API + path, { method, signal: AbortSignal.timeout(90000), headers: { Authorization: 'Bearer ' + jwt(), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  } catch { throw new Err('Enable Banking ne répond pas. Vérifie ta connexion internet et réessaie.'); }
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const code = String(j.error || j.code || r.status);
  const e = new Err(({
    EXPIRED_SESSION: 'L’autorisation a expiré : reconnecte la banque.',
    ASPSP_RATE_LIMIT_EXCEEDED: 'La banque limite le nombre de mises à jour par jour. Réessaie dans 6 heures.',
    REDIRECT_URI_NOT_ALLOWED: 'L’adresse de retour n’est pas enregistrée dans Enable Banking : ' + RETOUR,
    ASPSP_TIMEOUT: 'La banque ne répond pas. Réessaie plus tard.',
    ASPSP_ERROR: 'La banque a renvoyé une erreur. Réessaie plus tard.',
  })[code] || (r.status === 401 || r.status === 403 ? 'Accès refusé par Enable Banking. Vérifie que l’application est active et que la clé est la bonne.' : 'Erreur Enable Banking') + ` (${code}${j.message ? ' : ' + String(j.message).slice(0, 200) : ''})`);
  e.code = code;
  throw e;
}
let banksCache;
async function banks() {
  if (!banksCache) {
    const { aspsps = [] } = await eb('GET', '/aspsps?country=BE&psu_type=personal&service=AIS');
    banksCache = aspsps.filter(a => /\bING\b|BNP|Fortis|Hello ?bank|Trade ?Republic/i.test(a.name)).map(a => ({ name: a.name, max: a.maximum_consent_validity }));
  }
  return banksCache;
}
const slug = n => /Trade ?Republic/i.test(n) ? 'tr' : /\bING\b/i.test(n) ? 'ing' : /Hello ?bank/i.test(n) ? 'hello' : /BNP|Fortis/i.test(n) ? 'bnp' : n.toLowerCase().replace(/[^a-z0-9]/g, '');
const pending = new Map();
async function connect(name) {
  const bank = (await banks()).find(b => b.name === name);
  if (!bank) throw new Err('Banque inconnue.');
  const state = randomUUID(), days = Math.min((bank.max || 90 * 86400) * 1000, 180 * DAY);
  const r = await eb('POST', '/auth', {
    access: { valid_until: new Date(Date.now() + days - 6e5).toISOString() },
    aspsp: { name, country: 'BE' }, state, redirect_url: RETOUR, psu_type: 'personal', language: 'fr',
  });
  if (!/^https:\/\//.test(r.url) && !process.env.MF_TEST_API) throw new Err('Adresse de connexion inattendue.');
  pending.set(state, { name, t: Date.now() });
  return { url: r.url };
}
async function callback(q) {
  const p = pending.get(q.get('state'));
  pending.delete(q.get('state'));
  if (!p || Date.now() - p.t > 36e5) throw new Err('Demande inconnue ou expirée. Relance la connexion depuis l’app.');
  if (q.get('error') || !q.get('code')) throw new Err('La banque n’a pas confirmé l’autorisation. Tu peux recommencer.');
  const s = await eb('POST', '/sessions', { code: q.get('code') });
  if (!s.accounts?.length) throw new Err('Aucun compte reçu. Dans Enable Banking, lie d’abord ce compte à ton application, puis recommence.');
  conf.sessions[p.name] = {
    id: s.session_id, until: s.access?.valid_until,
    accounts: s.accounts.filter(a => a.uid).map(a => ({ uid: a.uid, iban: (a.account_id?.iban || '').replace(/\W/g, '').toUpperCase(), hash: a.identification_hash || a.uid, fresh: true, currency: a.currency, savings: a.cash_account_type === 'SVGS' })),
  };
  saveConf();
}
function convert(list, acc) {
  const out = [], seen = {}, refs = new Set();
  for (const t of list) {
    const d = t.booking_date || t.transaction_date || t.value_date, amt = Math.abs(Number(t.transaction_amount?.amount));
    if (t.status !== 'BOOK' || !d || !Number.isFinite(amt) || t.transaction_amount.currency !== 'EUR') continue;
    const deb = t.credit_debit_indicator === 'DBIT', a = Math.round(amt * 100) / 100 * (deb ? -1 : 1);
    const other = deb ? t.creditor : t.debtor, iban = (deb ? t.creditor_account : t.debtor_account)?.iban || '';
    const info = (t.remittance_information || []).filter(Boolean).join(' · ').replace(/\s+/g, ' ').trim();
    let id;
    if (t.entry_reference) { id = 'eb|' + acc + '|' + t.entry_reference; if (refs.has(id)) continue; refs.add(id); }
    else {
      const h = createHash('sha256').update([d, a, other?.name, iban, info].join('|')).digest('hex').slice(0, 24);
      seen[h] = (seen[h] || 0) + 1; id = 'eb|' + acc + '|' + h + '#' + seen[h];
    }
    const o = { id, src: 'eb', acc, d, a, who: (other?.name || info || 'Sans libellé').replace(/\s+/g, ' ').slice(0, 80), txt: [info, iban].filter(Boolean).join(' · ') };
    if (acc === 'tr') {
      // Achat ou vente de titres : le nombre de parts n'est là que si Trade Republic le met dans le libellé.
      const isin = info.match(/\b[A-Z]{2}[A-Z0-9]{9}\d\b/)?.[0], order = /savings plan|buy trade|sell trade/i.test(info) || (isin && !/dividend|interest|distribution/i.test(info));
      const q = Number(info.match(/quantity:\s*([\d.]+)/i)?.[1]);
      if (order && isin && q > 0) {
        const name = info.split(isin)[1].replace(/,?\s*quantity:.*$/i, '').trim().split(' - ').pop() || isin;
        o.t = { sym: isin, name, sh: a < 0 ? q : -q, px: Math.abs(a) / q }; o.who = name;
      } else if (order) o.noq = true;
    }
    out.push(o);
  }
  return out;
}
async function sync(known = {}) {
  const accounts = [], errors = [];
  for (const [name, s] of Object.entries(conf.sessions)) for (const a of s.accounts) {
    const bank = slug(name), acc = bank === 'tr' && a === s.accounts[0] ? 'tr' : (bank === 'hello' ? 'bnp' : bank) + '-' + (a.iban || a.hash); // Hello bank! = BNP : même identifiant, jamais de doublon
    const label = ({ ing: 'ING', bnp: 'BNP Paribas Fortis', hello: 'Hello bank!', tr: 'Trade Republic' }[bank] || name) + (a.savings ? ' épargne' : '') + (acc === 'tr' ? '' : ' …' + (a.iban || a.hash).slice(-4));
    try {
      if (a.currency && a.currency !== 'EUR') throw new Err('Compte en ' + a.currency + ' ignoré.');
      const last = !a.fresh && /^\d{4}-\d\d-\d\d$/.test(known[acc]) ? Date.parse(known[acc]) - 10 * DAY : Date.now() - 730 * DAY;
      const list = [], base = `/accounts/${encodeURIComponent(a.uid)}`;
      let key = null, n = 0;
      do {
        const q = new URLSearchParams({ date_from: isoDay(Math.min(last, Date.now())), strategy: 'longest' });
        if (key) q.set('continuation_key', key);
        const r = await eb('GET', `${base}/transactions?${q}`);
        list.push(...(r.transactions || [])); key = r.continuation_key;
        if (++n > 200) throw new Err('Trop de pages reçues, mise à jour interrompue.');
      } while (key);
      // Solde comptable de préférence : il correspond aux opérations confirmées.
      const { balances = [] } = await eb('GET', `${base}/balances`);
      const b = ['CLBD', 'ITBD', 'CLAV', 'ITAV', 'XPCD'].map(x => balances.find(y => y.balance_type === x)).find(Boolean) || balances[0];
      const v = Number(b?.balance_amount?.amount);
      accounts.push({ id: acc, name: label, iban: a.iban, tx: convert(list, acc), anchor: b && Number.isFinite(v) ? { a: v, d: b.balance_type === 'CLBD' && b.reference_date || null } : null });
      if (a.fresh) { delete a.fresh; saveConf(); }
    } catch (e) { if (!(e instanceof Err)) console.error(e); errors.push(label + ' : ' + (e instanceof Err ? e.message : 'erreur inattendue')); }
  }
  return { accounts, errors };
}
async function status() {
  const r = { ready: !!conf.key, retour: RETOUR, connected: Object.entries(conf.sessions).map(([name, s]) => ({ name, until: s.until, n: s.accounts.length })), banks: [], error: '' };
  if (r.ready) try { r.banks = (await banks()).map(b => b.name); if (!r.banks.length) r.error = 'Tes banques n’apparaissent pas dans la liste d’Enable Banking.'; } catch (e) { r.error = e.message; }
  return r;
}
function setKey({ name, pem }) {
  const appId = String(name || '').replace(/(\s*\(\d+\))?\.pem$/i, '').trim();
  if (!UUID.test(appId)) throw new Err('Garde le nom d’origine du fichier : c’est l’identifiant de ton application, suivi de .pem.');
  let k; try { k = createPrivateKey(String(pem)); } catch { throw new Err('Ce fichier n’est pas une clé privée valide.'); }
  if (k.asymmetricKeyType !== 'rsa') throw new Err('Il faut une clé RSA.');
  if (conf.appId !== appId) conf.sessions = {};
  conf.appId = appId; conf.key = k.export({ type: 'pkcs8', format: 'pem' }); banksCache = null; saveConf();
  return {};
}
async function disconnect(name) {
  const s = conf.sessions[name]; if (!s) return {};
  try { await eb('DELETE', '/sessions/' + encodeURIComponent(s.id)); }
  catch (e) { if (!/SESSION/.test(e.code || '')) throw e; }
  delete conf.sessions[name]; saveConf(); return {};
}

/* ---------- Serveur local ---------- */
const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'] };
for (const n of [180, 192, 512]) FILES[`/icon-${n}.png`] = [`icon-${n}.png`, 'image/png'];
const ACTIONS = { status, sync: b => sync(b.known), key: setKey, connect: b => connect(b.name), disconnect: b => disconnect(b.name) };
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const server = http.createServer(async (req, res) => {
  const send = (c, t, b, h = {}) => { res.writeHead(c, { 'Content-Type': t, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...h }); res.end(b); };
  // Bloque les autres sites et appareils : seul localhost est accepté.
  if (req.headers.host !== `localhost:${PORT}`) return send(403, 'text/plain', 'Interdit');
  const u = new URL(req.url, ORIGIN);
  try {
    if (req.method === 'GET' && u.pathname === '/retour') {
      try { await callback(u.searchParams); } catch (e) {
        if (!(e instanceof Err)) console.error(e);
        return send(400, 'text/html; charset=utf-8', `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><title>Connexion</title><body style="font:16px system-ui;max-width:560px;margin:60px auto;padding:0 16px"><h1 style="font-size:20px">Connexion non terminée</h1><p>${esc(e instanceof Err ? e.message : 'Erreur inattendue.')}</p><p><a href="/">Revenir à l’app</a></p>`);
      }
      return send(302, 'text/plain', '', { Location: '/#sync' });
    }
    if (req.method === 'GET' && FILES[u.pathname]) {
      const [f, t] = FILES[u.pathname]; let b = readFileSync(join(ICI, f));
      if (f === 'index.html') b = b.toString().replace("connect-src 'none'", "connect-src 'self'");
      return send(200, t, b);
    }
    const act = req.method === 'POST' && u.pathname.startsWith('/api/') && Object.hasOwn(ACTIONS, u.pathname.slice(5)) && ACTIONS[u.pathname.slice(5)];
    if (!act) return send(404, 'text/plain', 'Introuvable');
    if (req.headers.origin !== ORIGIN || req.headers['content-type'] !== 'application/json') return send(403, 'text/plain', 'Interdit');
    let s = ''; for await (const c of req) if ((s += c).length > 1e5) return send(413, 'text/plain', 'Trop gros');
    send(200, 'application/json', JSON.stringify(await act(JSON.parse(s || '{}'))));
  } catch (e) {
    if (!(e instanceof Err)) console.error(e);
    send(400, 'application/json', JSON.stringify({ error: e instanceof Err ? e.message : 'Erreur inattendue. Regarde la fenêtre du programme.' }));
  }
});
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `Le programme tourne déjà : ouvre ${ORIGIN}` : e); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\nMes finances est ouvert sur ${ORIGIN}\nGarde cette fenêtre ouverte. Pour arrêter : Ctrl + C.\n`);
  if (process.env.MF_TEST_API) return;
  const [c, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', ORIGIN]] : process.platform === 'darwin' ? ['open', [ORIGIN]] : ['xdg-open', [ORIGIN]];
  spawn(c, a, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
});
