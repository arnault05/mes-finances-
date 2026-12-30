// Serveur en ligne « Mes finances » (Cloudflare Worker + Durable Object).
// Fermé par défaut : sans Cloudflare Access actif, tout est refusé.
import { DurableObject } from 'cloudflare:workers';
import { createPrivateKey, createHash, randomUUID, sign } from 'node:crypto';

const VERSION = { commit: 'd58e13a56e464930b1387bd8c2f527cfd97164ee', sha256: '82526a6315fd1563bba01505d1fa99eddc953ba0ac9cf254bc4b44b853cb88d4' }; // version exacte de index.html servie
const PAGES = 'https://arnault05.github.io/mes-finances-/', RETOUR = PAGES + 'retour-banque.html';
const DAY = 864e5, UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
class Err extends Error {}
const isoDay = t => new Date(t).toISOString().slice(0, 10);
const slug = n => /Trade ?Republic/i.test(n) ? 'tr' : /\bING\b/i.test(n) ? 'ing' : /Hello ?bank/i.test(n) ? 'hello' : /BNP|Fortis/i.test(n) ? 'bnp' : n.toLowerCase().replace(/[^a-z0-9]/g, '');
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const reply = (c, t, b, h = {}) => new Response(b, { status: c, headers: { 'Content-Type': t, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', ...h } });
const json = (o, c = 200) => reply(c, 'application/json', JSON.stringify(o));
const page = (c, h, p) => reply(c, 'text/html; charset=utf-8', `<!DOCTYPE html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h}</title><body style="font:16px system-ui;max-width:560px;margin:60px auto;padding:0 16px"><h1 style="font-size:20px">${h}</h1><p>${esc(p)}</p><p><a href="/">Revenir à l’app</a></p>`);

export default {
  async fetch(req, env, ctx) {
    if (!ctx.access) return page(403, 'Accès fermé', 'La protection Cloudflare Access n’est pas active : rien n’est accessible.');
    const ns = env.COFFRE.jurisdiction('eu');
    return ns.get(ns.idFromName('moi')).fetch(req);
  },
};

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

export class Coffre extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.db = ctx.storage; this.api = 'https://api.enablebanking.com';
    ctx.blockConcurrencyWhile(async () => {
      this.conf = await this.read('conf') || { appId: null, key: null, sessions: {}, pending: {}, last: null, errors: [] };
      this.inbox = await this.read('inbox') || { rev: 0, accounts: {} };
      this.rev = await this.db.get('rev') || 0;
    });
  }
  // Une valeur est limitée à 2 Mo : les gros contenus sont découpés.
  async read(k) {
    const n = await this.db.get(k + ':n'); if (!n) return null;
    const m = await this.db.get(Array.from({ length: n }, (_, i) => k + ':' + i));
    return JSON.parse(Array.from({ length: n }, (_, i) => m.get(k + ':' + i)).join(''));
  }
  parts(k, o) {
    const s = JSON.stringify(o), r = {}; let n = 0;
    for (let i = 0; i < s.length; i += 5e5) r[k + ':' + n++] = s.slice(i, i + 5e5);
    if (n > 60) throw new Err('Trop de données à enregistrer.');
    r[k + ':n'] = n; return r;
  }
  saveConf() { return this.db.put(this.parts('conf', this.conf)); }

  /* ---------- Enable Banking ---------- */
  async eb(method, path, body) {
    const { key, appId } = this.conf;
    if (!key) throw new Err('Ajoute d’abord ta clé Enable Banking.');
    const b = o => Buffer.from(JSON.stringify(o)).toString('base64url'), iat = Math.floor(Date.now() / 1000);
    const s = b({ typ: 'JWT', alg: 'RS256', kid: appId }) + '.' + b({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 3600 });
    let r;
    try {
      r = await fetch(this.api + path, { method, signal: AbortSignal.timeout(90000), headers: { Authorization: 'Bearer ' + s + '.' + sign('RSA-SHA256', Buffer.from(s), key).toString('base64url'), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    } catch { throw new Err('Enable Banking ne répond pas. Réessaie plus tard.'); }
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
  async banks() {
    if (!this.list) {
      const { aspsps = [] } = await this.eb('GET', '/aspsps?country=BE&psu_type=personal&service=AIS');
      this.list = aspsps.filter(a => /\bING\b|BNP|Fortis|Hello ?bank|Trade ?Republic/i.test(a.name)).map(a => ({ name: a.name, max: a.maximum_consent_validity }));
    }
    return this.list;
  }
  async status() {
    const c = this.conf, r = { ready: !!c.key, last: c.last, connected: Object.entries(c.sessions).map(([name, s]) => ({ name, until: s.until, n: s.accounts.length })), banks: [], error: '' };
    if (r.ready) try { r.banks = (await this.banks()).map(b => b.name); if (!r.banks.length) r.error = 'Tes banques n’apparaissent pas dans la liste d’Enable Banking.'; } catch (e) { r.error = e.message; }
    return r;
  }
  async key({ name, pem }) {
    const appId = String(name || '').replace(/(\s*\(\d+\))?\.pem$/i, '').trim();
    if (!UUID.test(appId)) throw new Err('Garde le nom d’origine du fichier : c’est l’identifiant de ton application, suivi de .pem.');
    let k; try { k = createPrivateKey(String(pem)); } catch { throw new Err('Ce fichier n’est pas une clé privée valide.'); }
    if (k.asymmetricKeyType !== 'rsa') throw new Err('Il faut une clé RSA.');
    if (this.conf.appId !== appId) this.conf.sessions = {};
    this.conf.appId = appId; this.conf.key = k.export({ type: 'pkcs8', format: 'pem' }); this.list = null;
    await this.saveConf(); return {};
  }
  async connect({ name }) {
    const bank = (await this.banks()).find(b => b.name === name);
    if (!bank) throw new Err('Banque inconnue.');
    const state = 'c.' + randomUUID(), days = Math.min((bank.max || 90 * 86400) * 1000, 180 * DAY);
    const r = await this.eb('POST', '/auth', {
      access: { valid_until: new Date(Date.now() + days - 6e5).toISOString() },
      aspsp: { name, country: 'BE' }, state, redirect_url: RETOUR, psu_type: 'personal', language: 'fr',
    });
    if (!/^https:\/\//.test(r.url)) throw new Err('Adresse de connexion inattendue.');
    const P = this.conf.pending; for (const k in P) if (Date.now() - P[k].t > 36e5) delete P[k];
    P[state] = { name, t: Date.now() }; await this.saveConf();
    return { url: r.url };
  }
  async callback(q) {
    const st = q.get('state') || '', P = this.conf.pending, p = Object.hasOwn(P, st) ? P[st] : null;
    delete P[st]; await this.saveConf();
    if (!p || Date.now() - p.t > 36e5) throw new Err('Demande inconnue ou expirée. Relance la connexion depuis l’app.');
    if (q.get('error') || !q.get('code')) throw new Err('La banque n’a pas confirmé l’autorisation. Tu peux recommencer.');
    const s = await this.eb('POST', '/sessions', { code: q.get('code') });
    if (!s.accounts?.length) throw new Err('Aucun compte reçu. Dans Enable Banking, lie d’abord ce compte à ton application, puis recommence.');
    this.conf.sessions[p.name] = {
      id: s.session_id, until: s.access?.valid_until,
      accounts: s.accounts.filter(a => a.uid).map(a => ({ uid: a.uid, iban: (a.account_id?.iban || '').replace(/\W/g, '').toUpperCase(), hash: a.identification_hash || a.uid, currency: a.currency, savings: a.cash_account_type === 'SVGS' })),
    };
    await this.saveConf();
  }
  async disconnect({ name }) {
    if (!Object.hasOwn(this.conf.sessions, name)) return {};
    try { await this.eb('DELETE', '/sessions/' + encodeURIComponent(this.conf.sessions[name].id)); }
    catch (e) { if (!/SESSION/.test(e.code || '')) throw e; }
    delete this.conf.sessions[name]; this.conf.errors = []; await this.saveConf(); return {};
  }

  /* ---------- Lecture des banques ---------- */
  refresh() { return this.running ??= this.pull().finally(() => { this.running = null; }); }
  async pull() {
    const errors = []; let left = 45; // offre gratuite : 50 requêtes externes par passage
    if (Object.keys(this.conf.sessions).length) await this.db.setAlarm(Date.now() + DAY / 3);
    for (const [name, s] of Object.entries(this.conf.sessions)) for (const a of s.accounts) {
      const bank = slug(name), acc = bank === 'tr' && a === s.accounts[0] ? 'tr' : (bank === 'hello' ? 'bnp' : bank) + '-' + (a.iban || a.hash); // Hello bank! = BNP : même identifiant, jamais de doublon
      const label = ({ ing: 'ING', bnp: 'BNP Paribas Fortis', hello: 'Hello bank!', tr: 'Trade Republic' }[bank] || name) + (a.savings ? ' épargne' : '') + (acc === 'tr' ? '' : ' …' + (a.iban || a.hash).slice(-4));
      try {
        if (a.currency && a.currency !== 'EUR') throw new Err('Compte en ' + a.currency + ' ignoré.');
        if (left < 2) throw new Err('Trop de pages reçues. Relance la mise à jour plus tard.');
        const { balances = [] } = await this.eb('GET', `/accounts/${encodeURIComponent(a.uid)}/balances`); left--;
        const list = [], from = isoDay(a.last ? Date.parse(a.last) - 10 * DAY : Date.now() - 730 * DAY);
        let key = null;
        do {
          const q = new URLSearchParams({ date_from: from, strategy: 'longest' });
          if (key) q.set('continuation_key', key);
          const r = await this.eb('GET', `/accounts/${encodeURIComponent(a.uid)}/transactions?${q}`); left--;
          list.push(...(r.transactions || [])); key = r.continuation_key;
        } while (key && left > 0);
        if (key) errors.push(label + ' : historique incomplet, il y a trop d’opérations. Complète avec un CSV.');
        // Solde comptable de préférence : il correspond aux opérations confirmées.
        const b = ['CLBD', 'ITBD', 'CLAV', 'ITAV', 'XPCD'].map(x => balances.find(y => y.balance_type === x)).find(Boolean) || balances[0];
        const v = Number(b?.balance_amount?.amount), today = new Date().toLocaleDateString('sv', { timeZone: 'Europe/Brussels' });
        const box = this.inbox.accounts[acc], tx = new Map((box?.tx || []).map(t => [t.id, t]));
        for (const t of convert(list, acc)) tx.set(t.id, t);
        this.inbox.accounts[acc] = { id: acc, name: label, iban: a.iban, tx: [...tx.values()], anchor: b && Number.isFinite(v) ? { a: v, d: b.balance_type === 'CLBD' && b.reference_date || today } : null };
        this.inbox.rev++; a.last = isoDay(Date.now());
        await this.db.put({ ...this.parts('inbox', this.inbox), ...this.parts('conf', this.conf) });
      } catch (e) { if (!(e instanceof Err)) console.error(e.name); errors.push(label + ' : ' + (e instanceof Err ? e.message : 'erreur inattendue')); }
    }
    this.conf.last = Date.now(); this.conf.errors = errors; await this.saveConf();
  }
  async alarm() {
    // Trois fois par jour. Les erreurs sont gardées pour l’app, sans relance immédiate.
    try { await this.refresh(); } catch (e) { console.error(e.name); }
  }
  box() { return { ack: this.inbox.rev, accounts: Object.values(this.inbox.accounts), last: this.conf.last, errors: this.conf.errors }; }
  async sync() { await this.refresh(); return this.box(); }

  /* ---------- Données de l’app ---------- */
  async load() { return { rev: this.rev, state: await this.read('state'), ...this.box() }; }
  async save({ rev, ack, redo, state: s }) {
    if (s?.v !== 1 || s.demo || !Array.isArray(s.tx) || !Array.isArray(s.manual) || !s.accounts || !s.rules || !s.prices) throw new Err('Données invalides, rien n’a été enregistré.');
    if (rev !== this.rev) return { conflict: true };
    const w = this.parts('state', s); w.rev = ++this.rev;
    if (ack && ack === this.inbox.rev) { this.inbox.accounts = {}; this.inbox.rev++; Object.assign(w, this.parts('inbox', this.inbox)); }
    if (redo) { for (const x of Object.values(this.conf.sessions)) for (const a of x.accounts) delete a.last; Object.assign(w, this.parts('conf', this.conf)); }
    await this.db.put(w);
    return { rev: this.rev };
  }
  async app() {
    let h = await this.read('app');
    if (h?.sha !== VERSION.sha256) {
      const r = await fetch(`https://raw.githubusercontent.com/arnault05/mes-finances-/${VERSION.commit}/index.html`), t = await r.text();
      if (createHash('sha256').update(t).digest('hex') !== VERSION.sha256) throw new Err('La version de l’app n’a pas pu être vérifiée. Réessaie dans une minute.');
      h = { sha: VERSION.sha256, t }; await this.db.put(this.parts('app', h));
    }
    return h.t.replace('<html lang="fr">', '<html lang="fr" data-serveur="1">')
      .replace("connect-src 'none'", "connect-src 'self'").replace("img-src 'self' data:", "img-src 'self' data: https://arnault05.github.io").replace("worker-src 'self'", "worker-src 'none'")
      .replace('<link rel="manifest" href="manifest.webmanifest">', '<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">')
      .replaceAll('href="icon-', `href="${PAGES}icon-`);
  }
  async fetch(req) {
    const u = new URL(req.url);
    try {
      if (req.method === 'GET' && u.pathname === '/') return reply(200, 'text/html; charset=utf-8', await this.app());
      if (req.method === 'GET' && u.pathname === '/retour') {
        try { await this.callback(u.searchParams); } catch (e) { return page(400, 'Connexion non terminée', e instanceof Err ? e.message : 'Erreur inattendue.'); }
        return reply(302, 'text/plain', '', { Location: '/#sync' });
      }
      const act = u.pathname.slice(5);
      if (req.method !== 'POST' || !u.pathname.startsWith('/api/') || !['status', 'key', 'connect', 'disconnect', 'sync', 'load', 'save'].includes(act)) return reply(404, 'text/plain', 'Introuvable');
      if (req.headers.get('origin') !== u.origin || req.headers.get('content-type') !== 'application/json') return reply(403, 'text/plain', 'Interdit');
      return json(await this[act](await req.json()));
    } catch (e) {
      if (!(e instanceof Err)) console.error(e.name);
      return u.pathname === '/' ? page(500, 'App indisponible', e instanceof Err ? e.message : 'Erreur inattendue.') : json({ error: e instanceof Err ? e.message : 'Erreur inattendue du serveur.' }, 400);
    }
  }
}
