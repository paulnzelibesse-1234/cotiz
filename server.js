// Cotiz — suivi des cotisations (Node + PostgreSQL), prêt pour Render
const express = require('express');
const path = require('path');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3200;
const ADMIN_CODE = process.env.ADMIN_CODE || 'change-moi';
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL manquant : ajoute-le dans les variables d\'environnement.'); process.exit(1); }

// SSL pour les bases externes (Render External URL, Neon…) ; pas pour localhost ni l'URL interne Render (hôte sans point)
const hote = (() => { try { return new URL(DATABASE_URL).hostname; } catch (e) { return ''; } })();
const sansSSL = !hote || !hote.includes('.') || /^(localhost|127\.0\.0\.1)$/.test(hote) || process.env.PGSSL === 'off';
const pool = new Pool({ connectionString: DATABASE_URL, ssl: sansSSL ? false : { rejectUnauthorized: false } });

async function initBase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cotisations (
      id SERIAL PRIMARY KEY, titre TEXT NOT NULL, montant INTEGER NOT NULL CHECK (montant > 0),
      date_limite TEXT NOT NULL, cree_le TIMESTAMPTZ DEFAULT now());
    CREATE TABLE IF NOT EXISTS membres (
      id SERIAL PRIMARY KEY, cotisation_id INTEGER NOT NULL REFERENCES cotisations(id) ON DELETE CASCADE,
      nom TEXT NOT NULL, telephone TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS versements (
      id SERIAL PRIMARY KEY, membre_id INTEGER NOT NULL REFERENCES membres(id) ON DELETE CASCADE,
      montant INTEGER NOT NULL CHECK (montant > 0), date TEXT NOT NULL, note TEXT DEFAULT '', cree_le TIMESTAMPTZ DEFAULT now());
  `);
}

const app = express();
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const estAdmin = req => (req.get('x-admin-code') || '') === ADMIN_CODE;
const admin = (req, res, next) => estAdmin(req) ? next() : res.status(401).json({ erreur: 'Code admin incorrect.' });
const dateOk = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const entier = v => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? n : null; };
const lireMembres = txt => String(txt || '').split('\n').map(l => l.trim()).filter(Boolean)
  .map(l => { const [nom, tel = ''] = l.split(';').map(s => s.trim()); return { nom: nom.slice(0, 80), tel: tel.slice(0, 30) }; })
  .filter(m => m.nom);
const verifCotisation = b => {
  const titre = String(b.titre || '').trim().slice(0, 80), montant = entier(b.montant);
  if (!titre || !montant || !dateOk(b.date_limite)) return null;
  return { titre, montant, date_limite: b.date_limite };
};
const ok = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ erreur: 'Erreur du serveur.' }); });

// ---------- lecture (tout le monde) ----------
app.get('/api/etat', ok(async (req, res) => {
  const [c, m, v] = await Promise.all([
    pool.query('SELECT id, titre, montant, date_limite FROM cotisations ORDER BY id DESC'),
    pool.query('SELECT id, cotisation_id AS cid, nom, telephone AS tel FROM membres ORDER BY id'),
    pool.query('SELECT id, membre_id AS mid, montant, date, note FROM versements ORDER BY date DESC, id DESC'),
  ]);
  res.set('Cache-Control', 'no-store').json({ cotisations: c.rows, membres: m.rows, versements: v.rows });
}));

app.post('/api/connexion', (req, res) => (req.body && req.body.code === ADMIN_CODE) ? res.json({ ok: true }) : res.status(401).json({ erreur: 'Code incorrect.' }));

// ---------- écriture (admin) ----------
app.post('/api/cotisations', admin, ok(async (req, res) => {
  const d = verifCotisation(req.body); if (!d) return res.status(400).json({ erreur: 'Champs invalides.' });
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const { rows } = await cl.query('INSERT INTO cotisations (titre, montant, date_limite) VALUES ($1,$2,$3) RETURNING id', [d.titre, d.montant, d.date_limite]);
    for (const m of lireMembres(req.body.membres))
      await cl.query('INSERT INTO membres (cotisation_id, nom, telephone) VALUES ($1,$2,$3)', [rows[0].id, m.nom, m.tel]);
    await cl.query('COMMIT');
    res.json({ id: rows[0].id });
  } catch (e) { await cl.query('ROLLBACK'); throw e; } finally { cl.release(); }
}));

app.put('/api/cotisations/:id', admin, ok(async (req, res) => {
  const id = Number(req.params.id), d = verifCotisation(req.body);
  if (!d) return res.status(400).json({ erreur: 'Champs invalides.' });
  const cl = await pool.connect();
  try {
    await cl.query('BEGIN');
    const r = await cl.query('UPDATE cotisations SET titre=$1, montant=$2, date_limite=$3 WHERE id=$4', [d.titre, d.montant, d.date_limite, id]);
    if (!r.rowCount) { await cl.query('ROLLBACK'); return res.status(404).json({ erreur: 'Cotisation introuvable.' }); }
    // on garde les membres existants (et leurs versements) quand le nom est identique
    const anciens = (await cl.query('SELECT id, nom FROM membres WHERE cotisation_id=$1', [id])).rows;
    const gardes = new Set();
    for (const m of lireMembres(req.body.membres)) {
      const ex = anciens.find(a => !gardes.has(a.id) && a.nom.toLowerCase() === m.nom.toLowerCase());
      if (ex) { gardes.add(ex.id); await cl.query('UPDATE membres SET telephone=$1 WHERE id=$2', [m.tel, ex.id]); }
      else await cl.query('INSERT INTO membres (cotisation_id, nom, telephone) VALUES ($1,$2,$3)', [id, m.nom, m.tel]);
    }
    const partis = anciens.filter(a => !gardes.has(a.id)).map(a => a.id);
    if (partis.length) await cl.query('DELETE FROM membres WHERE id = ANY($1::int[])', [partis]);
    await cl.query('COMMIT');
    res.json({ id });
  } catch (e) { await cl.query('ROLLBACK'); throw e; } finally { cl.release(); }
}));

app.delete('/api/cotisations/:id', admin, ok(async (req, res) => {
  await pool.query('DELETE FROM cotisations WHERE id=$1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

app.post('/api/versements', admin, ok(async (req, res) => {
  const mid = Number(req.body.mid), montant = entier(req.body.montant);
  if (!mid || !montant || !dateOk(req.body.date)) return res.status(400).json({ erreur: 'Champs invalides.' });
  const { rows } = await pool.query('INSERT INTO versements (membre_id, montant, date, note) SELECT id, $2, $3, $4 FROM membres WHERE id=$1 RETURNING id',
    [mid, montant, req.body.date, String(req.body.note || '').trim().slice(0, 80)]);
  if (!rows.length) return res.status(404).json({ erreur: 'Membre introuvable.' });
  res.json({ id: rows[0].id });
}));

app.delete('/api/versements/:id', admin, ok(async (req, res) => {
  await pool.query('DELETE FROM versements WHERE id=$1', [Number(req.params.id)]);
  res.json({ ok: true });
}));

app.get('/sante', (req, res) => res.send('ok'));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

initBase().then(() => app.listen(PORT, () => console.log(`Cotiz démarré sur le port ${PORT}`)))
  .catch(e => { console.error('Connexion à la base impossible :', e.message); process.exit(1); });
