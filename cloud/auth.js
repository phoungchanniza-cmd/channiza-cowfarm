/**
 * cloud/auth.js — login, sessions and role-based access control
 * -------------------------------------------------------------
 *  - Passwords are checked with bcrypt (bcryptjs); only hashes are stored.
 *  - On login a random 256-bit session token is created, stored in the
 *    sessions table and sent as an HttpOnly cookie (JavaScript in the page
 *    cannot read it, which protects it against XSS theft).
 *  - Roles:
 *      owner   everything (incl. fan override and internet simulation)
 *      worker  view + acknowledge alerts
 *      vet     read-only
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const COOKIE = 'scf_session';
const SESSION_MS = 12 * 3600 * 1000; // 12 h (real time)
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function makeAuth(db) {
  const qUser = db.prepare('SELECT * FROM users WHERE username = ?');
  const qSession = db.prepare(`SELECT u.id, u.username, u.role, u.display_name FROM sessions s
                               JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?`);
  const qInsert = db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)');
  const qDelete = db.prepare('DELETE FROM sessions WHERE token = ?');

  /** Look up the user of a request (or of a WebSocket upgrade request). */
  function userFromRequest(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    return token ? qSession.get(token, Date.now()) || null : null;
  }

  async function login(req, res) {
    const { username, password } = req.body || {};
    const user = username && qUser.get(String(username));
    // Always run bcrypt (even for unknown users) so timing does not reveal valid usernames.
    const ok = await bcrypt.compare(String(password || ''), user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) return res.status(401).json({ error: 'Wrong username or password' });
    const token = crypto.randomBytes(32).toString('hex');
    qInsert.run(token, user.id, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`);
    res.json({ username: user.username, role: user.role, display_name: user.display_name });
  }

  function logout(req, res) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) qDelete.run(token);
    res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    res.json({ ok: true });
  }

  /** Express middleware: require a logged-in user, optionally with one of the given roles. */
  function requireRole(...roles) {
    return (req, res, next) => {
      const user = userFromRequest(req);
      if (!user) return res.status(401).json({ error: 'Login required' });
      if (roles.length && !roles.includes(user.role)) return res.status(403).json({ error: `Role '${user.role}' is not allowed to do this` });
      req.user = user;
      next();
    };
  }

  return { login, logout, requireRole, userFromRequest };
}

module.exports = { makeAuth, parseCookies };
