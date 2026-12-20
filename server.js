const express = require('express'), crypto = require('crypto'), jwt = require('jsonwebtoken');
const { Pool, types } = require('pg');
const { OAuth2Client } = require('google-auth-library');
types.setTypeParser(20, Number); // BIGINT -> number

const { DATABASE_URL, GOOGLE_CLIENT_ID, JWT_SECRET } = process.env;
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});
const google = new OAuth2Client(GOOGLE_CLIENT_ID);
const MULTS = [50, 14, 4, 2, 1, 0.5, 0.3, 0.5, 1, 2, 4, 14, 50]; // ~95% return
const ROWS = 12, DAILY = 100000;

const app = express();
app.use(express.json());
app.use(express.static('public'));

const wrap = f => (q, s) => f(q, s).catch(e => { console.error(e); s.status(500).json({ error: 'Server error' }); });
const auth = (q, s, n) => {
  try { q.uid = jwt.verify((q.headers.authorization || '').slice(7), JWT_SECRET).id; n(); }
  catch { s.status(401).json({ error: 'Sign in to play' }); }
};

app.get('/api/config', (q, s) => s.json({ clientId: GOOGLE_CLIENT_ID, mults: MULTS }));

app.post('/api/login', wrap(async (q, s) => {
  const t = await google.verifyIdToken({ idToken: q.body.credential, audience: GOOGLE_CLIENT_ID });
  const p = t.getPayload();
  await pool.query(
    'INSERT INTO users(id,name) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET name=$2',
    [p.sub, p.name || 'Player']);
  s.json({ token: jwt.sign({ id: p.sub }, JWT_SECRET, { expiresIn: '30d' }) });
}));

// Grants the daily $100,000 once per (UTC) day, then returns the player.
app.get('/api/me', auth, wrap(async (q, s) => {
  const g = await pool.query(
    `UPDATE users SET balance=balance+$2, best=GREATEST(best,balance+$2), last_claim=CURRENT_DATE
     WHERE id=$1 AND (last_claim IS NULL OR last_claim<CURRENT_DATE)`, [q.uid, DAILY]);
  const { rows: [u] } = await pool.query('SELECT name,balance FROM users WHERE id=$1', [q.uid]);
  if (!u) return s.status(401).json({ error: 'Sign in to play' });
  s.json({ ...u, bonus: g.rowCount > 0, daily: DAILY });
}));

// The server decides the outcome, so the balance can't be faked in the browser.
app.post('/api/bet', auth, wrap(async (q, s) => {
  const amt = Math.floor(Number(q.body.amount));
  if (!(amt >= 1 && amt <= 1e15)) return s.status(400).json({ error: 'Enter a bet of $1 or more' });
  const path = Array.from({ length: ROWS }, () => crypto.randomInt(2));
  const slot = path.reduce((a, b) => a + b, 0);
  const win = Math.floor(amt * MULTS[slot]);
  const r = await pool.query(
    `UPDATE users SET balance=balance-$2+$3, best=GREATEST(best,balance-$2+$3)
     WHERE id=$1 AND balance>=$2 RETURNING balance`, [q.uid, amt, win]);
  if (!r.rowCount) return s.status(400).json({ error: "You don't have enough money for that bet" });
  s.json({ path, slot, win, balance: r.rows[0].balance });
}));

app.get('/api/leaderboard', wrap(async (q, s) =>
  s.json((await pool.query('SELECT name,best FROM users ORDER BY best DESC LIMIT 10')).rows)));

pool.query(`CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, name TEXT, balance BIGINT DEFAULT 0, best BIGINT DEFAULT 0, last_claim DATE)`)
  .then(() => app.listen(process.env.PORT || 3000, () => console.log('Plinko is running')))
  .catch(e => { console.error(e); process.exit(1); });
