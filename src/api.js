// Atelier Pico — serveur des comptes (Cloudflare Pages Functions)
// Toutes les adresses /api/... arrivent ici.
// Réglages à mettre dans Cloudflare (Settings > Variables and Secrets / Bindings) :
//   DB                  base D1 (binding)
//   GOOGLE_CLIENT_ID    identifiant OAuth Google (type « Application Web »)
//   RESEND_API_KEY      clé de Resend pour envoyer les codes par e-mail (secret)
//   MAIL_FROM           expéditeur, ex. « Atelier Pico <code@ton-domaine.be> »

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, nom TEXT, role TEXT DEFAULT 'eleve', google_sub TEXT, ecole_id INTEGER, cree INTEGER);
CREATE TABLE IF NOT EXISTS ecoles(id INTEGER PRIMARY KEY AUTOINCREMENT, nom TEXT NOT NULL, code TEXT UNIQUE NOT NULL, owner_id INTEGER NOT NULL, cree INTEGER);
CREATE TABLE IF NOT EXISTS codes(email TEXT PRIMARY KEY, hash TEXT NOT NULL, expire INTEGER NOT NULL, essais INTEGER DEFAULT 0, envoye INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expire INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS projets(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, nom TEXT NOT NULL, data TEXT NOT NULL, maj INTEGER);
CREATE INDEX IF NOT EXISTS projets_user ON projets(user_id);`;
let schemaOk = false;

const COOKIE = 'ap_session';
const JOUR = 86400000;
const ROLES = ['eleve', 'prof', 'ecole'];

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
const erreur = (msg, status = 400) => json({ erreur: msg }, status);

async function sha256(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
function hasard(n, alphabet) {
  const v = crypto.getRandomValues(new Uint32Array(n));
  return [...v].map(x => alphabet[x % alphabet.length]).join('');
}
const emailOk = e => typeof e === 'string' && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const propre = (t, max = 80) => String(t || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

function lireCookie(req) {
  const c = req.headers.get('cookie') || '';
  const m = c.match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([A-Za-z0-9]+)'));
  return m ? m[1] : null;
}

async function utilisateur(env, req) {
  const tok = lireCookie(req);
  if (!tok) return null;
  const h = await sha256(tok);
  const r = await env.DB.prepare('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.hash=? AND s.expire>?').bind(h, Date.now()).first();
  return r || null;
}

async function ouvreSession(env, userId) {
  const tok = hasard(40, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789');
  await env.DB.prepare('INSERT INTO sessions(hash,user_id,expire) VALUES(?,?,?)').bind(await sha256(tok), userId, Date.now() + 30 * JOUR).run();
  await env.DB.prepare('DELETE FROM sessions WHERE expire<?').bind(Date.now()).run();
  return `${COOKIE}=${tok}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`;
}

async function trouveOuCree(env, email, nom, googleSub) {
  email = email.toLowerCase();
  let u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  if (!u) {
    await env.DB.prepare('INSERT INTO users(email,nom,role,google_sub,cree) VALUES(?,?,?,?,?)').bind(email, propre(nom) || email.split('@')[0], 'eleve', googleSub || null, Date.now()).run();
    u = await env.DB.prepare('SELECT * FROM users WHERE email=?').bind(email).first();
  } else if (googleSub && !u.google_sub) {
    await env.DB.prepare('UPDATE users SET google_sub=? WHERE id=?').bind(googleSub, u.id).run();
  }
  return u;
}

async function profil(env, u) {
  let ecole = null;
  if (u.ecole_id) {
    const e = await env.DB.prepare('SELECT id,nom,code,owner_id FROM ecoles WHERE id=?').bind(u.ecole_id).first();
    if (e) ecole = { nom: e.nom, proprio: e.owner_id === u.id, code: e.owner_id === u.id ? e.code : undefined };
  }
  return { email: u.email, nom: u.nom, role: u.role, google: !!u.google_sub, ecole };
}

async function corps(req) {
  if (!(req.headers.get('content-type') || '').includes('application/json')) throw new Error('format');
  const t = await req.text();
  if (t.length > 2_000_000) throw new Error('trop gros');
  return JSON.parse(t || '{}');
}

async function envoieMail(env, email, code) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM,
      to: [email],
      subject: `Ton code Atelier Pico : ${code}`,
      text: `Bonjour,\n\nTon code de connexion à l'Atelier Pico est : ${code}\n\nIl est valable 10 minutes. Si tu n'as rien demandé, ignore cet e-mail.`,
      html: `<p>Bonjour,</p><p>Ton code de connexion à l'Atelier Pico est :</p><p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p><p>Il est valable 10 minutes. Si tu n'as rien demandé, ignore cet e-mail.</p>`,
    }),
  });
  if (!r.ok) throw new Error('envoi ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

export async function onRequest({ request: req, env, params }) {
  if (!env.DB) return erreur('Base de données non reliée (binding DB manquant).', 500);
  if (!schemaOk) { await env.DB.exec(SCHEMA.trim()); schemaOk = true; }
  const chemin = (params.route || []).join('/');
  const M = req.method;
  try {
    // ---- configuration publique ----
    if (chemin === 'config' && M === 'GET')
      return json({ google: env.GOOGLE_CLIENT_ID || null, email: !!(env.RESEND_API_KEY && env.MAIL_FROM) });

    // ---- connexion Google ----
    if (chemin === 'google' && M === 'POST') {
      if (!env.GOOGLE_CLIENT_ID) return erreur('Connexion Google non configurée.', 503);
      const { credential } = await corps(req);
      if (typeof credential !== 'string' || credential.length > 5000) return erreur('Jeton Google manquant.');
      const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
      if (!r.ok) return erreur('Jeton Google refusé.', 401);
      const g = await r.json();
      if (g.aud !== env.GOOGLE_CLIENT_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(g.iss) || String(g.email_verified) !== 'true' || +g.exp * 1000 < Date.now())
        return erreur('Jeton Google invalide.', 401);
      const u = await trouveOuCree(env, g.email, g.name, g.sub);
      return json({ ok: true, moi: await profil(env, u) }, 200, { 'set-cookie': await ouvreSession(env, u.id) });
    }

    // ---- code par e-mail ----
    if (chemin === 'code/envoyer' && M === 'POST') {
      if (!env.RESEND_API_KEY || !env.MAIL_FROM) return erreur('Envoi d\'e-mails non configuré.', 503);
      const email = String((await corps(req)).email || '').trim().toLowerCase();
      if (!emailOk(email)) return erreur('Adresse e-mail invalide.');
      const avant = await env.DB.prepare('SELECT envoye FROM codes WHERE email=?').bind(email).first();
      if (avant && Date.now() - avant.envoye < 60000) return erreur('Attends une minute avant de redemander un code.', 429);
      const code = hasard(6, '0123456789');
      await env.DB.prepare('INSERT OR REPLACE INTO codes(email,hash,expire,essais,envoye) VALUES(?,?,?,0,?)')
        .bind(email, await sha256(email + ':' + code), Date.now() + 10 * 60000, Date.now()).run();
      await envoieMail(env, email, code);
      return json({ ok: true });
    }
    if (chemin === 'code/verifier' && M === 'POST') {
      const b = await corps(req);
      const email = String(b.email || '').trim().toLowerCase(), code = String(b.code || '').replace(/\D/g, '');
      const c = await env.DB.prepare('SELECT * FROM codes WHERE email=?').bind(email).first();
      if (!c || c.expire < Date.now()) return erreur('Code expiré : redemande un nouveau code.', 401);
      if (c.essais >= 5) return erreur('Trop d\'essais : redemande un nouveau code.', 429);
      if (c.hash !== await sha256(email + ':' + code)) {
        await env.DB.prepare('UPDATE codes SET essais=essais+1 WHERE email=?').bind(email).run();
        return erreur('Code incorrect.', 401);
      }
      await env.DB.prepare('DELETE FROM codes WHERE email=?').bind(email).run();
      const u = await trouveOuCree(env, email, b.nom, null);
      return json({ ok: true, moi: await profil(env, u) }, 200, { 'set-cookie': await ouvreSession(env, u.id) });
    }

    // ---- à partir d'ici : il faut être connecté ----
    const u = await utilisateur(env, req);
    if (chemin === 'moi' && M === 'GET') return json({ moi: u ? await profil(env, u) : null });
    if (chemin === 'deconnexion' && M === 'POST') {
      const tok = lireCookie(req);
      if (tok) await env.DB.prepare('DELETE FROM sessions WHERE hash=?').bind(await sha256(tok)).run();
      return json({ ok: true }, 200, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0` });
    }
    if (!u) return erreur('Connecte-toi d\'abord.', 401);

    if (chemin === 'profil' && M === 'POST') {
      const b = await corps(req);
      const nom = propre(b.nom) || u.nom, role = ROLES.includes(b.role) ? b.role : u.role;
      await env.DB.prepare('UPDATE users SET nom=?, role=? WHERE id=?').bind(nom, role, u.id).run();
      return json({ moi: await profil(env, { ...u, nom, role }) });
    }

    // ---- écoles ----
    if (chemin === 'ecole/creer' && M === 'POST') {
      if (u.role === 'eleve') return erreur('Seuls les comptes « professeur » ou « école » peuvent créer une école.', 403);
      const nom = propre((await corps(req)).nom, 120);
      if (!nom) return erreur('Donne un nom à l\'école.');
      const code = hasard(6, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
      await env.DB.prepare('INSERT INTO ecoles(nom,code,owner_id,cree) VALUES(?,?,?,?)').bind(nom, code, u.id, Date.now()).run();
      const e = await env.DB.prepare('SELECT id FROM ecoles WHERE code=?').bind(code).first();
      await env.DB.prepare('UPDATE users SET ecole_id=? WHERE id=?').bind(e.id, u.id).run();
      return json({ moi: await profil(env, { ...u, ecole_id: e.id }) });
    }
    if (chemin === 'ecole/rejoindre' && M === 'POST') {
      const code = propre((await corps(req)).code, 12).toUpperCase();
      const e = await env.DB.prepare('SELECT id FROM ecoles WHERE code=?').bind(code).first();
      if (!e) return erreur('Code d\'école inconnu.', 404);
      await env.DB.prepare('UPDATE users SET ecole_id=? WHERE id=?').bind(e.id, u.id).run();
      return json({ moi: await profil(env, { ...u, ecole_id: e.id }) });
    }
    if (chemin === 'ecole/quitter' && M === 'POST') {
      await env.DB.prepare('UPDATE users SET ecole_id=NULL WHERE id=?').bind(u.id).run();
      return json({ moi: await profil(env, { ...u, ecole_id: null }) });
    }
    if (chemin === 'ecole/membres' && M === 'GET') {
      const e = u.ecole_id && await env.DB.prepare('SELECT * FROM ecoles WHERE id=?').bind(u.ecole_id).first();
      if (!e || (e.owner_id !== u.id && u.role === 'eleve')) return erreur('Réservé au professeur ou à l\'école.', 403);
      const r = await env.DB.prepare('SELECT u.nom,u.email,u.role,(SELECT COUNT(*) FROM projets p WHERE p.user_id=u.id) AS projets FROM users u WHERE u.ecole_id=? ORDER BY u.role DESC,u.nom').bind(e.id).all();
      return json({ ecole: e.nom, membres: r.results });
    }

    // ---- projets sauvegardés dans le compte ----
    if (chemin === 'projets' && M === 'GET') {
      const r = await env.DB.prepare('SELECT id,nom,maj FROM projets WHERE user_id=? ORDER BY maj DESC').bind(u.id).all();
      return json({ projets: r.results });
    }
    if (chemin === 'projets' && M === 'POST') {
      const b = await corps(req);
      const nom = propre(b.nom, 100) || 'Projet sans nom', data = typeof b.data === 'string' ? b.data : '';
      if (!data || data.length > 1_500_000) return erreur('Projet vide ou trop gros.');
      if (b.id) {
        const r = await env.DB.prepare('UPDATE projets SET nom=?,data=?,maj=? WHERE id=? AND user_id=?').bind(nom, data, Date.now(), +b.id, u.id).run();
        if (!r.meta.changes) return erreur('Projet introuvable.', 404);
        return json({ id: +b.id });
      }
      const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM projets WHERE user_id=?').bind(u.id).first();
      if (n.n >= 200) return erreur('Maximum 200 projets par compte.', 403);
      const r = await env.DB.prepare('INSERT INTO projets(user_id,nom,data,maj) VALUES(?,?,?,?)').bind(u.id, nom, data, Date.now()).run();
      return json({ id: r.meta.last_row_id });
    }
    const m = chemin.match(/^projets\/(\d+)$/);
    if (m && M === 'GET') {
      const p = await env.DB.prepare('SELECT id,nom,data,maj FROM projets WHERE id=? AND user_id=?').bind(+m[1], u.id).first();
      return p ? json(p) : erreur('Projet introuvable.', 404);
    }
    if (m && M === 'DELETE') {
      await env.DB.prepare('DELETE FROM projets WHERE id=? AND user_id=?').bind(+m[1], u.id).run();
      return json({ ok: true });
    }
    return erreur('Adresse inconnue.', 404);
  } catch (e) {
    if (e.message === 'format' || e instanceof SyntaxError) return erreur('Requête mal formée.');
    console.log('erreur', e && e.stack || e);
    return erreur('Erreur du serveur : ' + (e.message || 'inconnue'), 500);
  }
}
