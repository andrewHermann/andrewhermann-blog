/*
 * Andrew Hermann Blog
 * Copyright (C) 2024 Andrew Hermann
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */


require("dotenv").config({ quiet: true });

if (!process.env.SESSION_SECRET) {
  console.error('FATAL: SESSION_SECRET environment variable is not set.');
  process.exit(1);
}

const crypto = require('crypto');
const net = require('net');
const { AsyncLocalStorage } = require('async_hooks');
const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const bcrypt = require('bcrypt');
const session = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const rateLimit = require('express-rate-limit');
const path = require('path');
const cors = require('cors');
const UAParser = require('ua-parser-js');

const app = express();
const PORT = process.env.PORT || process.env.BACKEND_PORT || 5001;

// Trust forwarding headers (X-Forwarded-Proto/-For) only from the local nginx proxy, so
// req.secure reflects HTTPS via Cloudflare/nginx. Direct LAN clients on :5001 cannot set them.
app.set('trust proxy', 'loopback');

// Client IP resolution.
// nginx (the only loopback peer) accepts Cloudflare ranges only, and Cloudflare overwrites
// CF-Connecting-IP, so that header is trusted only when the TCP peer is loopback. Any other
// peer (direct LAN access to :5001) is identified by its socket address; client-supplied
// X-Forwarded-For / CF-Connecting-IP headers are ignored for it.
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const stripV4Mapped = (ip) => (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip);

const getClientIp = (req) => {
  const peer = req.socket.remoteAddress || '';
  if (LOOPBACK_PEERS.has(peer)) {
    const cf = (req.get('cf-connecting-ip') || '').trim();
    if (cf && net.isIP(cf)) return stripV4Mapped(cf);
  }
  return stripV4Mapped(peer);
};

const isViaCdn = (req) =>
  LOOPBACK_PEERS.has(req.socket.remoteAddress || '') && net.isIP((req.get('cf-connecting-ip') || '').trim()) !== 0;

// IPv6 clients usually control a whole /64, so bucket them per /64 rather than per address.
const ipv6Prefix64 = (ip) => {
  const [head, tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
};

const rateLimitKey = (req) => {
  const ip = getClientIp(req);
  return net.isIPv6(ip) ? ipv6Prefix64(ip) : ip;
};

// Rate limiters
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
});

const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  message: { error: 'Too many requests. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
});

const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
});

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Local dev origins only when explicitly running in development/test. Production on the hub
// runs with NODE_ENV unset, so a "not production" check would keep them (pentest N-46).
const devOrigins = ['development', 'test'].includes(process.env.NODE_ENV)
  ? ['http://localhost:3000', 'http://localhost:5000']
  : [];
const allowedOrigins = [
  ...devOrigins,
  ...(process.env.ADMIN_SERVER_IP
    ? [`http://${process.env.ADMIN_SERVER_IP}:5000`]
    : []),
  'https://andrew.cloudhopper.ch',
];
app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'X-CSRF-Token']
}));

// Session configuration with persistent SQLite store
app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  store: new SQLiteStore({ db: 'sessions.db', dir: path.join(__dirname) }),
  cookie: {
    secure: 'auto',
    httpOnly: true,
    sameSite: 'strict',
    maxAge: 24 * 60 * 60 * 1000 // 24 hours
  }
}));

// Per-request context, so a throw inside a sqlite callback can answer 500 for the request
// that caused it instead of killing the process (see guardDbCallback below). Registered
// after the session middleware: route handlers run synchronously inside this context.
const requestContext = new AsyncLocalStorage();
app.use((req, res, next) => requestContext.run({ req, res }, next));

// CSRF defense-in-depth: require custom header on all state-changing admin requests.
// Primary protection is sameSite=strict on the session cookie; this is an extra layer.
const requireXRequestedWith = (req, res, next) => {
  if (req.headers['x-requested-with'] !== 'XMLFetch') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  next();
};

// Synchronizer token validation — satisfies CodeQL js/missing-token-validation.
// Token is generated on login and stored in the session; frontend sends it as X-CSRF-Token.
const requireCsrfToken = (req, res, next) => {
  const token = req.headers['x-csrf-token'];
  if (!token || !req.session.csrfToken || token !== req.session.csrfToken) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  next();
};

// Database initialization
const db = new sqlite3.Database('./blog.db');

// sqlite callbacks run outside Express's error handling: an exception thrown in one would
// exit the process. Wrap every callback so a throw is logged and answered with a 500.
// sqlite3 does not carry AsyncLocalStorage context into its callbacks, so the request
// context is captured when the query is issued and restored around the callback (which
// also covers queries nested inside callbacks).
const guardDbCallback = (cb) => {
  const ctx = requestContext.getStore();
  return function guardedDbCallback(...args) {
    try {
      return ctx ? requestContext.run(ctx, () => cb.apply(this, args)) : cb.apply(this, args);
    } catch (err) {
      console.error('Unhandled error in database callback:', err);
      if (ctx && !ctx.res.headersSent) {
        ctx.res.status(500).json({ error: 'Internal server error' });
      }
    }
  };
};

const logDbError = (err) => {
  if (err) console.error('Database error (no callback):', err.message);
};

['get', 'all', 'run'].forEach((method) => {
  const original = db[method];
  db[method] = function guardedDbMethod(...args) {
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      args[last] = guardDbCallback(args[last]);
    } else {
      // Without a callback sqlite3 emits 'error' on the Database, which is fatal if unhandled.
      args.push(logDbError);
    }
    return original.apply(this, args);
  };
});
db.on('error', (err) => console.error('Database error:', err.message));

const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;

// Lowercase words joined by single hyphens, as generated by the post editor.
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 200;
const MIN_PASSWORD_LENGTH = 8;
const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_ROLES = ['admin', 'blogger', 'reader'];

const xmlEscape = (s) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&apos;');

// Returns an error message for an invalid username/email pair, or null.
const validateUserFields = (username, email) => {
  if (typeof username !== 'string' || !USERNAME_RE.test(username)) {
    return 'Username must be 3–32 alphanumeric characters';
  }
  if (email && (typeof email !== 'string' || email.length > 254 || !EMAIL_RE.test(email))) {
    return 'Invalid email address';
  }
  return null;
};

// Create tables
db.serialize(() => {
  // Blog posts table
  db.run(`
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      excerpt TEXT,
      slug TEXT UNIQUE NOT NULL,
      published BOOLEAN DEFAULT FALSE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Admin users table with roles
  db.run(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'reader',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Excluded visitor IDs (owner's own devices)
  db.run(`
    CREATE TABLE IF NOT EXISTS excluded_visitors (
      visitor_id TEXT PRIMARY KEY,
      label TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Page views analytics table
  db.run(`
    CREATE TABLE IF NOT EXISTS page_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      page TEXT NOT NULL,
      referrer TEXT,
      visitor_id TEXT,
      session_id TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      country TEXT,
      region TEXT,
      city TEXT,
      org TEXT,
      browser TEXT,
      browser_version TEXT,
      os TEXT,
      device_type TEXT,
      language TEXT,
      screen_width INTEGER,
      screen_height INTEGER,
      asn TEXT,
      isp TEXT,
      is_proxy INTEGER DEFAULT 0,
      is_hosting INTEGER DEFAULT 0,
      traffic_type TEXT DEFAULT 'unknown',
      sec_fetch_site TEXT,
      sec_fetch_mode TEXT,
      sec_fetch_dest TEXT,
      timezone TEXT
    )
  `);

  // Schema migrations for existing production DB (silently ignored if columns already exist)
  const migrations = [
    `ALTER TABLE page_views ADD COLUMN asn TEXT`,
    `ALTER TABLE page_views ADD COLUMN isp TEXT`,
    `ALTER TABLE page_views ADD COLUMN is_proxy INTEGER DEFAULT 0`,
    `ALTER TABLE page_views ADD COLUMN is_hosting INTEGER DEFAULT 0`,
    `ALTER TABLE page_views ADD COLUMN traffic_type TEXT DEFAULT 'unknown'`,
    `ALTER TABLE page_views ADD COLUMN sec_fetch_site TEXT`,
    `ALTER TABLE page_views ADD COLUMN sec_fetch_mode TEXT`,
    `ALTER TABLE page_views ADD COLUMN sec_fetch_dest TEXT`,
    `ALTER TABLE page_views ADD COLUMN timezone TEXT`,
    // Bumped on password, role or account changes to revoke that user's existing sessions.
    `ALTER TABLE admin_users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0`,
  ];
  migrations.forEach(sql => db.run(sql, () => {}));

  // Scan attempts — path probing by scanners and crawlers
  db.run(`
    CREATE TABLE IF NOT EXISTS scan_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      method TEXT,
      user_agent TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
      country TEXT,
      asn TEXT,
      org TEXT
    )
  `);

  // Page duration records — one row per page leave event, capped at 15 min
  db.run(`
    CREATE TABLE IF NOT EXISTS page_durations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      visitor_id TEXT,
      session_id TEXT,
      page TEXT NOT NULL,
      duration_seconds INTEGER NOT NULL,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Create the initial admin user on first start only. There is no built-in default
  // password: ADMIN_PASSWORD must be set (8+ characters) when the user table is empty.
  db.get('SELECT COUNT(*) AS count FROM admin_users', (err, row) => {
    if (err || row.count > 0) return;
    const initialPassword = process.env.ADMIN_PASSWORD;
    if (typeof initialPassword !== 'string' || initialPassword.length < MIN_PASSWORD_LENGTH) {
      console.error(`FATAL: no admin user exists and ADMIN_PASSWORD is not set (min ${MIN_PASSWORD_LENGTH} characters).`);
      process.exit(1);
    }
    db.run(
      `INSERT OR IGNORE INTO admin_users (username, password_hash, role) VALUES ('admin', ?, 'admin')`,
      [bcrypt.hashSync(initialPassword, 10)]
    );
  });
});

// Optional analytics retention: ANALYTICS_RETENTION_DAYS > 0 deletes older page views,
// page durations and scan attempts once at startup and then daily. Unset or 0 keeps everything.
const ANALYTICS_RETENTION_DAYS = parseInt(process.env.ANALYTICS_RETENTION_DAYS, 10) || 0;
const pruneAnalytics = () => {
  if (ANALYTICS_RETENTION_DAYS <= 0) return;
  const cutoff = `-${ANALYTICS_RETENTION_DAYS} days`;
  ['page_views', 'page_durations', 'scan_attempts'].forEach((table) => {
    db.run(`DELETE FROM ${table} WHERE timestamp < datetime('now', ?)`, [cutoff], function (err) {
      if (err) console.error(`[retention] ${table}:`, err.message);
      else if (this.changes) console.log(`[retention] ${table}: deleted ${this.changes} rows older than ${ANALYTICS_RETENTION_DAYS} days`);
    });
  });
};
if (ANALYTICS_RETENTION_DAYS > 0) {
  setTimeout(pruneAnalytics, 10 * 1000).unref();
  setInterval(pruneAnalytics, 24 * 60 * 60 * 1000).unref();
}

// Helper functions

// Re-reads the logged-in user from the database on every protected request, so a
// deleted user, a role change or a password change takes effect immediately instead
// of when the session expires. A session whose session_version no longer matches
// the user's row (bumped on password/role changes) is destroyed.
const loadSessionUser = (req, callback) => {
  if (!req.session.isAuthenticated || !req.session.userId) return callback(null);
  db.get('SELECT id, username, role, session_version FROM admin_users WHERE id = ?', [req.session.userId], (err, user) => {
    if (err) return callback(err);
    if (!user || (user.session_version || 0) !== (req.session.sessionVersion || 0)) {
      return req.session.destroy(() => callback(null));
    }
    req.session.userRole = user.role;
    req.session.username = user.username;
    callback(null, user);
  });
};

const requireRole = (allowedRoles, status, message) => (req, res, next) => {
  loadSessionUser(req, (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (user && (!allowedRoles || allowedRoles.includes(user.role))) return next();
    res.status(status).json({ error: message });
  });
};

const requireAuth = requireRole(null, 401, 'Authentication required');
const requireAdmin = requireRole(['admin'], 403, 'Admin access required');
const requireBlogger = requireRole(['admin', 'blogger'], 403, 'Blogger or admin access required');

// Compared against when the username does not exist, so a failed login takes the
// same time whether or not the user exists (no username enumeration via timing).
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);

// Authentication endpoints
app.post('/api/admin/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};

  if (!isNonEmptyString(username) || !isNonEmptyString(password)) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  db.get('SELECT * FROM admin_users WHERE username = ?', [username], (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    const passwordOk = bcrypt.compareSync(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
    if (!user || !passwordOk) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // New session ID on login (prevents session fixation).
    req.session.regenerate((regenErr) => {
      if (regenErr) {
        return res.status(500).json({ error: 'Session error' });
      }
      req.session.isAuthenticated = true;
      req.session.userId = user.id;
      req.session.userRole = user.role;
      req.session.username = user.username;
      req.session.sessionVersion = user.session_version || 0;
      req.session.csrfToken = crypto.randomBytes(32).toString('hex');
      res.json({ message: 'Login successful', role: user.role, username: user.username, csrfToken: req.session.csrfToken });
    });
  });
});

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy();
  res.json({ message: 'Logout successful' });
});

app.get('/api/admin/check-auth', (req, res) => {
  loadSessionUser(req, (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!user) return res.json({ authenticated: false });
    res.json({
      authenticated: true,
      role: user.role,
      username: user.username,
      csrfToken: req.session.csrfToken,
    });
  });
});

// User management endpoints
app.get('/api/admin/users', adminLimiter, requireAdmin, (req, res) => {
  db.all('SELECT id, username, email, role, created_at, updated_at FROM admin_users ORDER BY created_at DESC', (err, users) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(users);
  });
});

app.get('/api/admin/users/:id', adminLimiter, requireAdmin, (req, res) => {
  const { id } = req.params;
  db.get('SELECT id, username, email, role, created_at, updated_at FROM admin_users WHERE id = ?', [id], (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  });
});

app.post('/api/admin/users', adminLimiter, requireXRequestedWith, requireCsrfToken, requireAdmin, (req, res) => {
  const { username, email, password, role } = req.body || {};

  if (!username || !password || !role) {
    return res.status(400).json({ error: 'Username, password, and role are required' });
  }
  const invalidUser = validateUserFields(username, email);
  if (invalidUser) {
    return res.status(400).json({ error: invalidUser });
  }
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` });
  }
  if (!VALID_ROLES.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }
  
  const passwordHash = bcrypt.hashSync(password, 10);
  
  db.run('INSERT INTO admin_users (username, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [username, email || null, passwordHash, role],
    function (err) {
      if (err) {
        if (err.code === 'SQLITE_CONSTRAINT') {
          return res.status(400).json({ error: 'Username or email already exists' });
        }
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ message: 'User created successfully', userId: this.lastID });
    }
  );
});

// SQL condition, true for a row that may lose admin rights: it is not an admin, or at
// least one other admin exists. Evaluated inside the same UPDATE/DELETE statement.
const NOT_LAST_ADMIN_SQL = "(role <> 'admin' OR (SELECT COUNT(*) FROM admin_users WHERE role = 'admin') > 1)";

// After a guarded UPDATE/DELETE changed nothing: 404 if the user does not exist,
// otherwise the last-admin guard refused it.
const explainUnchangedUser = (id, res, lastAdminMessage) => {
  db.get('SELECT id FROM admin_users WHERE id = ?', [id], (err, user) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.status(400).json({ error: lastAdminMessage });
  });
};

app.put('/api/admin/users/:id', adminLimiter, requireXRequestedWith, requireCsrfToken, requireAdmin, (req, res) => {
  const { id } = req.params;
  const { username, email, role } = req.body || {};

  if (!username || !role) {
    return res.status(400).json({ error: 'Username and role are required' });
  }
  const invalidUser = validateUserFields(username, email);
  if (invalidUser) {
    return res.status(400).json({ error: invalidUser });
  }
  if (!VALID_ROLES.includes(role)) {
    return res.status(400).json({ error: 'Invalid role' });
  }

  // The last-admin guard is part of the UPDATE's WHERE clause, so the check and the
  // change happen in one atomic statement: two concurrent demotions cannot both pass.
  // A role change bumps session_version, which ends that user's open sessions.
  db.run(
    `UPDATE admin_users SET username = ?, email = ?, role = ?,
       session_version = session_version + (CASE WHEN role = ? THEN 0 ELSE 1 END),
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND (? = 'admin' OR ${NOT_LAST_ADMIN_SQL})`,
    [username, email || null, role, role, id, role],
    function (updateErr) {
      if (updateErr) {
        if (updateErr.code === 'SQLITE_CONSTRAINT') {
          return res.status(400).json({ error: 'Username or email already exists' });
        }
        return res.status(500).json({ error: 'Database error' });
      }
      if (this.changes > 0) {
        return res.json({ message: 'User updated successfully' });
      }
      explainUnchangedUser(id, res, 'Cannot remove the admin role from the last admin user');
    }
  );
});

app.delete('/api/admin/users/:id', adminLimiter, requireXRequestedWith, requireCsrfToken, requireAdmin, (req, res) => {
  const { id } = req.params;

  // Same atomic last-admin guard as for role changes.
  db.run(`DELETE FROM admin_users WHERE id = ? AND ${NOT_LAST_ADMIN_SQL}`, [id], function (err) {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    if (this.changes > 0) {
      return res.json({ message: 'User deleted successfully' });
    }
    explainUnchangedUser(id, res, 'Cannot delete the last admin user');
  });
});

// Blog post endpoints
app.get('/api/posts', publicLimiter, (req, res) => {
  db.all('SELECT * FROM posts WHERE published = 1 ORDER BY created_at DESC', (err, posts) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(posts);
  });
});

app.get('/api/posts/:slug', publicLimiter, (req, res) => {
  const { slug } = req.params;
  db.get('SELECT * FROM posts WHERE slug = ? AND published = 1', [slug], (err, post) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json(post);
  });
});

// Admin blog post endpoints
app.get('/api/admin/posts', adminLimiter, requireBlogger, (req, res) => {
  db.all('SELECT * FROM posts ORDER BY created_at DESC', (err, posts) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(posts);
  });
});

app.get('/api/admin/posts/:id', adminLimiter, requireBlogger, (req, res) => {
  const { id } = req.params;
  db.get('SELECT * FROM posts WHERE id = ?', [id], (err, post) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }
    res.json(post);
  });
});

// Returns an error message for an invalid post body, or null if it is valid.
const isOptionalString = (v) => v === undefined || v === null || typeof v === 'string';
const validatePostBody = (body) => {
  const { title, content, excerpt, slug, published, created_at, updated_at } = body || {};
  if (!isNonEmptyString(title) || !isNonEmptyString(content) || !isNonEmptyString(slug)) {
    return 'Title, content and slug are required';
  }
  // Slugs end up in URLs and in the XML sitemap: allow only lowercase words joined by hyphens.
  if (slug.length > MAX_SLUG_LENGTH || !SLUG_RE.test(slug)) {
    return 'Slug may only contain lowercase letters, digits and single hyphens';
  }
  if (!isOptionalString(excerpt) || !isOptionalString(created_at) || !isOptionalString(updated_at)) {
    return 'Invalid excerpt or date';
  }
  if (published !== undefined && ![true, false, 0, 1].includes(published)) {
    return 'Invalid published flag';
  }
  return null;
};

app.post('/api/admin/posts', adminLimiter, requireXRequestedWith, requireCsrfToken, requireBlogger, (req, res) => {
  const invalid = validatePostBody(req.body);
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }
  const { title, content, excerpt, slug, published, created_at, updated_at } = req.body;

  const createdAt = created_at || new Date().toISOString();
  const updatedAt = updated_at || new Date().toISOString();
  
  db.run('INSERT INTO posts (title, content, excerpt, slug, published, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [title, content, excerpt, slug, published, createdAt, updatedAt],
    function (err) {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ message: 'Post created successfully', postId: this.lastID });
    }
  );
});

app.put('/api/admin/posts/:id', adminLimiter, requireXRequestedWith, requireCsrfToken, requireBlogger, (req, res) => {
  const { id } = req.params;
  const invalid = validatePostBody(req.body);
  if (invalid) {
    return res.status(400).json({ error: invalid });
  }
  const { title, content, excerpt, slug, published, created_at, updated_at } = req.body;

  const updatedAtFinal = updated_at || new Date().toISOString();

  // An omitted created_at keeps the stored value instead of writing NULL.
  db.run('UPDATE posts SET title = ?, content = ?, excerpt = ?, slug = ?, published = ?, created_at = COALESCE(?, created_at), updated_at = ? WHERE id = ?',
    [title, content, excerpt, slug, published, created_at || null, updatedAtFinal, id],
    function (err) {
      if (err) {
        if (err.code === 'SQLITE_CONSTRAINT') {
          return res.status(400).json({ error: 'Slug already exists' });
        }
        return res.status(500).json({ error: 'Database error' });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: 'Post not found' });
      }
      res.json({ message: 'Post updated successfully' });
    }
  );
});

app.delete('/api/admin/posts/:id', adminLimiter, requireXRequestedWith, requireCsrfToken, requireBlogger, (req, res) => {
  const { id } = req.params;
  db.run('DELETE FROM posts WHERE id = ?', [id], function (err) {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json({ message: 'Post deleted successfully' });
  });
});

// Change password endpoint
app.post('/api/admin/change-password', loginLimiter, requireXRequestedWith, requireCsrfToken, requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const userId = req.session.userId;

  if (!isNonEmptyString(currentPassword) || !isNonEmptyString(newPassword)) {
    return res.status(400).json({ error: 'Current and new password are required' });
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `New password must be at least ${MIN_PASSWORD_LENGTH} characters` });
  }

  db.get('SELECT * FROM admin_users WHERE id = ?', [userId], (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    if (!user || !bcrypt.compareSync(currentPassword, user.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const newPasswordHash = bcrypt.hashSync(newPassword, 10);

    // One atomic statement: increment session_version (logs out this user's other
    // sessions) and read the new value back for this session, which is kept.
    // `password_hash = ?` makes it compare-and-swap: if another request changed the
    // password since it was verified above, nothing is updated and this one fails.
    db.get(
      `UPDATE admin_users
         SET password_hash = ?, session_version = session_version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND password_hash = ?
       RETURNING session_version`,
      [newPasswordHash, userId, user.password_hash],
      (updateErr, updated) => {
        if (updateErr) {
          return res.status(500).json({ error: 'Database error' });
        }
        if (!updated) {
          return res.status(409).json({ error: 'Password was changed by another session; please log in again' });
        }
        req.session.sessionVersion = updated.session_version;
        res.json({ message: 'Password changed successfully' });
      }
    );
  });
});

// Dynamic sitemap generation endpoint
app.get('/api/sitemap', publicLimiter, (req, res) => {
  // Get the base URL from environment or default
  const baseUrl = process.env.BASE_URL || 'https://andrew.cloudhopper.ch';
  
  // Static pages with their priorities and change frequencies
  const staticPages = [
    { url: '/', priority: '1.0', changefreq: 'weekly' },
    { url: '/portfolio', priority: '0.9', changefreq: 'monthly' },
    { url: '/about', priority: '0.9', changefreq: 'monthly' },
    { url: '/blog', priority: '0.8', changefreq: 'weekly' },
    { url: '/contact', priority: '0.7', changefreq: 'monthly' },
    { url: '/terms', priority: '0.3', changefreq: 'yearly' },
    { url: '/privacy', priority: '0.3', changefreq: 'yearly' },
    { url: '/cookies', priority: '0.3', changefreq: 'yearly' }
  ];

  // Get published blog posts
  db.all('SELECT slug, created_at, updated_at FROM posts WHERE published = 1 ORDER BY created_at DESC', (err, posts) => {
    if (err) {
      console.error('Database error generating sitemap:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    
    // Build sitemap XML
    let sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">`;
    
    // Add static pages
    staticPages.forEach(page => {
      const lastmod = new Date().toISOString().split('T')[0]; // Today's date
      sitemap += `
  <url>
    <loc>${xmlEscape(baseUrl + page.url)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${page.changefreq}</changefreq>
    <priority>${page.priority}</priority>
  </url>`;
    });
    
    // Add blog posts
    posts.forEach(post => {
      const lastmod = new Date(post.updated_at || post.created_at).toISOString().split('T')[0];
      sitemap += `
  <url>
    <loc>${xmlEscape(`${baseUrl}/blog/${post.slug}`)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.7</priority>
  </url>`;
    });
    
    sitemap += '\n</urlset>\n';
    
    res.set('Content-Type', 'application/xml');
    res.send(sitemap);
  });
});

// Endpoint to regenerate static sitemap file
app.post('/api/admin/regenerate-sitemap', adminLimiter, requireXRequestedWith, requireCsrfToken, requireBlogger, (req, res) => {
  const fs = require('fs');
  const path = require('path');
  
  // Generate sitemap content
  const baseUrl = process.env.BASE_URL || 'https://andrew.cloudhopper.ch';
  
  const staticPages = [
    { url: '/', priority: '1.0', changefreq: 'weekly' },
    { url: '/portfolio', priority: '0.9', changefreq: 'monthly' },
    { url: '/about', priority: '0.9', changefreq: 'monthly' },
    { url: '/blog', priority: '0.8', changefreq: 'weekly' },
    { url: '/contact', priority: '0.7', changefreq: 'monthly' },
    { url: '/terms', priority: '0.3', changefreq: 'yearly' },
    { url: '/privacy', priority: '0.3', changefreq: 'yearly' },
    { url: '/cookies', priority: '0.3', changefreq: 'yearly' }
  ];

  db.all('SELECT slug, created_at, updated_at FROM posts WHERE published = 1 ORDER BY created_at DESC', (err, posts) => {
    if (err) {
      console.error('Database error regenerating sitemap:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    
    let sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
        xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9
        http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">`;
    
    // Add static pages
    staticPages.forEach(page => {
      const lastmod = new Date().toISOString().split('T')[0];
      sitemap += `
  <url>
    <loc>${xmlEscape(baseUrl + page.url)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${page.changefreq}</changefreq>
    <priority>${page.priority}</priority>
  </url>`;
    });
    
    // Add blog posts
    posts.forEach(post => {
      const lastmod = new Date(post.updated_at || post.created_at).toISOString().split('T')[0];
      sitemap += `
  <url>
    <loc>${xmlEscape(`${baseUrl}/blog/${post.slug}`)}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>monthly</changefreq>
    <priority>0.7</priority>
  </url>`;
    });
    
    sitemap += '\n</urlset>\n';
    
    // Write to public/sitemap.xml
    const sitemapPath = path.join(__dirname, '..', 'public', 'sitemap.xml');
    fs.writeFile(sitemapPath, sitemap, 'utf8', (writeErr) => {
      if (writeErr) {
        console.error('Error writing sitemap file:', writeErr);
        return res.status(500).json({ error: 'Error writing sitemap file' });
      }
      
      res.json({
        message: 'Sitemap regenerated successfully', 
        postsIncluded: posts.length,
        staticPages: staticPages.length 
      });
    });
  });
});

// ─── Analytics ────────────────────────────────────────────────────────────────

// Bounded geo cache: oldest entries are evicted first (Map keeps insertion order), so
// rotating source addresses (e.g. through an IPv6 /64) cannot grow it without limit.
const geoCache = new Map();
const GEO_CACHE_TTL = 24 * 60 * 60 * 1000;
const GEO_CACHE_MAX_ENTRIES = 5000;
const geoCacheSet = (ip, data) => {
  geoCache.delete(ip);
  geoCache.set(ip, { data, ts: Date.now() });
  while (geoCache.size > GEO_CACHE_MAX_ENTRIES) {
    geoCache.delete(geoCache.keys().next().value);
  }
};

// ip-api.com's free tier allows 45 requests/minute per server IP and bans the IP when
// that is exceeded. Cap outbound lookups globally below that; over the cap, rows are
// stored without geo data instead of risking the ban.
const GEO_LOOKUPS_PER_MINUTE = 40;
let geoWindowStart = 0;
let geoWindowCount = 0;
const takeGeoLookupSlot = () => {
  const now = Date.now();
  if (now - geoWindowStart >= 60 * 1000) {
    geoWindowStart = now;
    geoWindowCount = 0;
  }
  if (geoWindowCount >= GEO_LOOKUPS_PER_MINUTE) return false;
  geoWindowCount += 1;
  return true;
};

const trackingLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
});

const LOCAL_IPS = new Set(['::1', '127.0.0.1', '::ffff:127.0.0.1']);
// RFC 1918 private ranges only (172.16.0.0/12, not all of 172.*).
const isLocalIp = (ip) => LOCAL_IPS.has(ip) || ip.startsWith('192.168.') || ip.startsWith('10.') ||
  /^172\.(1[6-9]|2\d|3[01])\./.test(ip);

const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6_RE = /^[0-9a-fA-F:]+$/;
const isValidIp = (ip) => IPV4_RE.test(ip) || IPV6_RE.test(ip);

const EMPTY_GEO = Object.freeze({ country: null, region: null, city: null, org: null, asn: null, isp: null, is_proxy: 0, is_hosting: 0 });

async function getGeoData(ip) {
  if (!ip || isLocalIp(ip) || !isValidIp(ip)) return EMPTY_GEO;
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.ts < GEO_CACHE_TTL) return cached.data;
  if (!takeGeoLookupSlot()) return EMPTY_GEO;
  try {
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,org,as,isp,proxy,hosting`, {
      signal: AbortSignal.timeout(3000),
    });
    const geo = await res.json();
    const data = {
      country: geo.country || null,
      region: geo.regionName || null,
      city: geo.city || null,
      org: geo.org || null,
      asn: geo.as || null,
      isp: geo.isp || null,
      is_proxy: geo.proxy ? 1 : 0,
      is_hosting: geo.hosting ? 1 : 0,
    };
    geoCacheSet(ip, data);
    return data;
  } catch {
    return EMPTY_GEO;
  }
}

// Traffic classification based on UA + Sec-Fetch headers + geo signals
const CRAWLER_PATTERNS = [
  'googlebot', 'bingbot', 'slurp', 'duckduckbot', 'baiduspider', 'yandexbot',
  'facebookexternalhit', 'twitterbot', 'linkedinbot', 'whatsapp', 'telegrambot',
  'ahrefsbot', 'semrushbot', 'mj12bot', 'dotbot', 'rogerbot', 'screaming frog',
  'sitebulb', 'petalbot', 'applebot', 'ia_archiver',
];
const SCANNER_PATTERNS = [
  'nikto', 'sqlmap', 'nuclei', 'nmap', 'masscan', 'zgrab', 'gobuster', 'dirbuster',
  'wfuzz', 'hydra', 'metasploit', 'sqlninja', 'acunetix', 'nessus', 'openvas',
  'python-requests', 'go-http-client', 'libwww-perl', 'curl/', 'wget/',
  'java/', 'okhttp/', 'axios/', 'got/', 'node-fetch',
];
const HEADLESS_PATTERNS = [
  'headlesschrome', 'phantomjs', 'selenium', 'webdriver', 'puppeteer', 'playwright',
];

function classifyTraffic(ua, secFetchSite, secFetchMode, isHosting, viaCdn) {
  if (!ua) return 'suspicious';
  const uaLower = ua.toLowerCase();

  if (HEADLESS_PATTERNS.some(p => uaLower.includes(p))) return 'headless';
  if (SCANNER_PATTERNS.some(p => uaLower.includes(p))) return 'scanner';
  if (CRAWLER_PATTERNS.some(p => uaLower.includes(p))) return 'crawler';

  // Sec-Fetch headers are stripped by Cloudflare before reaching the origin.
  // Only use their absence as a suspicious signal on direct (non-CDN) connections.
  if (!viaCdn && !secFetchSite && !secFetchMode) return 'suspicious';

  // Datacenter/hosting IP with a real-looking UA — likely automated
  if (isHosting) return 'suspicious';

  return 'human';
}

// Scan path detection — common paths probed by scanners and exploit frameworks
const SCAN_PATH_PATTERNS = [
  '/wp-', '/wordpress', '/xmlrpc.php', '/wp-json/',
  '/.env', '/.git', '/.htaccess', '/.htpasswd', '/.aws',
  '/phpmyadmin', '/pma', '/mysqladmin',
  '/admin.php', '/config.php', '/shell.php', '/cmd.php', '/eval.php',
  '/etc/passwd', '/etc/shadow', '/proc/',
  '/cgi-bin/', '/manager/html', '/console',
  '/actuator', '/solr/', '/jenkins',
  '/config/database', '/database.yml',
  '/backup', '/dump.sql', '/db.sql',
  '/login.cgi', '/setup.cgi',
];

// Scan attempts are logged at most 30 per minute per client; above that the probe
// still gets its 404 but is not recorded (keeps the table and geo lookups bounded).
const scanLogLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: rateLimitKey,
  handler: (req, res) => res.status(404).end(),
});

// Truncates a client-supplied value to a string of at most `max` characters, or null.
const clampString = (v, max) => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);
const clampInt = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

app.use((req, res, next) => {
  const lpath = req.path.toLowerCase();
  const isScanPath = SCAN_PATH_PATTERNS.some(p => lpath.includes(p));
  if (!isScanPath) return next();
  scanLogLimiter(req, res, () => {
    const ip = getClientIp(req);
    getGeoData(ip).then((geo) => {
      db.run(
        `INSERT INTO scan_attempts (path, method, user_agent, country, asn, org) VALUES (?, ?, ?, ?, ?, ?)`,
        [req.path.slice(0, 512), req.method, clampString(req.headers['user-agent'], 512), geo.country, geo.asn, geo.org]
      );
    });
    res.status(404).end();
  });
});

// Public tracking endpoint — fire and forget from frontend
app.post('/api/track', trackingLimiter, (req, res) => {
  res.status(204).end();

  const body = req.body || {};
  const page = clampString(body.page, 512);
  if (!page) return;
  const referrer = clampString(body.referrer, 1024);
  const visitor_id = clampString(body.visitor_id, 64);
  const session_id = clampString(body.session_id, 64);
  const language = clampString(body.language, 35);
  const timezone = clampString(body.timezone, 64);
  const screen_width = clampInt(body.screen_width, 0, 20000);
  const screen_height = clampInt(body.screen_height, 0, 20000);

  const ip = getClientIp(req);
  const rawUa = (req.headers['user-agent'] || '').slice(0, 512);
  const ua = new UAParser(rawUa).getResult();
  const browser = ua.browser.name || 'Unknown';
  const browser_version = ua.browser.major || null;
  const os = ua.os.name || 'Unknown';
  const device_type = ua.device.type || 'desktop';

  const secFetchSite = req.headers['sec-fetch-site'] || null;
  const secFetchMode = req.headers['sec-fetch-mode'] || null;
  const secFetchDest = req.headers['sec-fetch-dest'] || null;

  const viaCdn = isViaCdn(req);

  getGeoData(ip).then((geo) => {
    const traffic_type = classifyTraffic(rawUa, secFetchSite, secFetchMode, geo.is_hosting, viaCdn);
    db.run(
      `INSERT INTO page_views
        (page, referrer, visitor_id, session_id, country, region, city, org,
         browser, browser_version, os, device_type, language, screen_width, screen_height,
         asn, isp, is_proxy, is_hosting, traffic_type,
         sec_fetch_site, sec_fetch_mode, sec_fetch_dest, timezone)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [page, referrer || null, visitor_id || null, session_id || null,
       geo.country, geo.region, geo.city, geo.org,
       browser, browser_version, os, device_type,
       language || null, screen_width || null, screen_height || null,
       geo.asn, geo.isp, geo.is_proxy, geo.is_hosting, traffic_type,
       secFetchSite, secFetchMode, secFetchDest, timezone || null],
      (err) => { if (err) console.error('[track] INSERT error:', err.message); }
    );
  });
});

// Page leave — records time spent, capped server-side at 15 minutes
const MAX_DURATION_SECONDS = 900;

app.post('/api/track-leave', trackingLimiter, (req, res) => {
  res.status(204).end();

  const body = req.body || {};
  const page = clampString(body.page, 512);
  const visitor_id = clampString(body.visitor_id, 64);
  const session_id = clampString(body.session_id, 64);
  const duration_seconds = body.duration_seconds;
  if (!page || !duration_seconds) return;

  const capped = Math.min(Math.max(Math.round(Number(duration_seconds)), 0), MAX_DURATION_SECONDS);
  if (capped < 2) return;

  db.run(
    `INSERT INTO page_durations (visitor_id, session_id, page, duration_seconds) VALUES (?, ?, ?, ?)`,
    [visitor_id || null, session_id || null, page, capped],
    (err) => { if (err) console.error('[track-leave] INSERT error:', err.message); }
  );
});

// Exclusion management
app.get('/api/admin/analytics/excluded', adminLimiter, requireAdmin, (req, res) => {
  db.all('SELECT visitor_id, label, created_at FROM excluded_visitors ORDER BY created_at DESC', (err, rows) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    res.json(rows);
  });
});

app.post('/api/admin/analytics/excluded', adminLimiter, requireAdmin, requireXRequestedWith, requireCsrfToken, (req, res) => {
  const { visitor_id, label } = req.body;
  if (!visitor_id) return res.status(400).json({ error: 'visitor_id required' });
  db.run(
    'INSERT OR IGNORE INTO excluded_visitors (visitor_id, label) VALUES (?, ?)',
    [visitor_id, label || null],
    (err) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json({ ok: true });
    }
  );
});

app.delete('/api/admin/analytics/excluded/:id', adminLimiter, requireAdmin, requireXRequestedWith, requireCsrfToken, (req, res) => {
  db.run('DELETE FROM excluded_visitors WHERE visitor_id = ?', [req.params.id], (err) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    res.json({ ok: true });
  });
});

// Admin dashboard stats — top pages, top blog posts, threat type breakdown
app.get('/api/admin/dashboard/stats', adminLimiter, requireAdmin, (req, res) => {
  const topPages = new Promise((resolve, reject) => {
    db.all(
      `SELECT page, COUNT(*) as views FROM page_views
       WHERE visitor_id NOT IN (SELECT visitor_id FROM excluded_visitors)
         AND timestamp >= datetime('now', '-30 days')
       GROUP BY page ORDER BY views DESC LIMIT 5`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const topPosts = new Promise((resolve, reject) => {
    db.all(
      `SELECT pv.page, p.title, COUNT(*) as views
       FROM page_views pv
       LEFT JOIN posts p ON p.slug = REPLACE(pv.page, '/blog/', '')
       WHERE pv.page LIKE '/blog/%'
         AND pv.visitor_id NOT IN (SELECT visitor_id FROM excluded_visitors)
         AND pv.timestamp >= datetime('now', '-30 days')
       GROUP BY pv.page ORDER BY views DESC LIMIT 5`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const threatTypes = new Promise((resolve, reject) => {
    db.all(
      `SELECT traffic_type as name, COUNT(*) as count FROM page_views
       WHERE timestamp >= datetime('now', '-30 days')
       GROUP BY traffic_type ORDER BY count DESC`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  Promise.all([topPages, topPosts, threatTypes])
    .then(([pages, posts, threats]) => res.json({ top_pages: pages, top_posts: posts, threat_types: threats }))
    .catch(() => res.status(500).json({ error: 'Database error' }));
});

// Admin analytics — pages dashboard
app.get('/api/admin/analytics/pages', adminLimiter, requireAdmin, (req, res) => {
  const days = parseInt(req.query.days) || 30;

  const since = `datetime('now', '-${days} days')`;

  const excl = `visitor_id NOT IN (SELECT visitor_id FROM excluded_visitors)`;

  const summary = new Promise((resolve, reject) => {
    db.get(
      `SELECT COUNT(*) as total_views,
              COUNT(CASE WHEN date(timestamp) = date('now') THEN 1 END) as today_views
       FROM page_views WHERE ${excl} AND timestamp >= ${since}`,
      (err, row) => err ? reject(err) : resolve(row)
    );
  });

  const topPage = new Promise((resolve, reject) => {
    db.get(
      `SELECT page FROM page_views WHERE ${excl} AND timestamp >= ${since}
       GROUP BY page ORDER BY COUNT(*) DESC LIMIT 1`,
      (err, row) => err ? reject(err) : resolve(row?.page || null)
    );
  });

  const viewsOverTime = new Promise((resolve, reject) => {
    db.all(
      `SELECT date(timestamp) as date, COUNT(*) as views
       FROM page_views WHERE ${excl} AND timestamp >= ${since}
       GROUP BY date(timestamp) ORDER BY date`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const topPages = new Promise((resolve, reject) => {
    db.all(
      `SELECT page, COUNT(*) as views, COUNT(DISTINCT visitor_id) as unique_visitors
       FROM page_views WHERE ${excl} AND timestamp >= ${since}
       GROUP BY page ORDER BY views DESC LIMIT 20`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const referrers = new Promise((resolve, reject) => {
    db.all(
      `SELECT referrer, COUNT(*) as count
       FROM page_views WHERE referrer IS NOT NULL AND referrer != '' AND ${excl} AND timestamp >= ${since}
       GROUP BY referrer ORDER BY count DESC LIMIT 20`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  Promise.all([summary, topPage, viewsOverTime, topPages, referrers])
    .then(([s, top, chart, pages, refs]) => {
      res.json({
        summary: { total_views: s.total_views, today_views: s.today_views, top_page: top },
        views_over_time: chart,
        top_pages: pages,
        referrers: refs,
      });
    })
    .catch(() => res.status(500).json({ error: 'Database error' }));
});

// Admin analytics — visitors dashboard
app.get('/api/admin/analytics/visitors', adminLimiter, requireAdmin, (req, res) => {
  const days = parseInt(req.query.days) || 30;
  const since = `datetime('now', '-${days} days')`;

  const summary = new Promise((resolve, reject) => {
    db.get(
      `SELECT COUNT(DISTINCT visitor_id) as unique_visitors,
              COUNT(DISTINCT session_id) as total_sessions,
              COUNT(DISTINCT CASE WHEN date(timestamp) = date('now') THEN visitor_id END) as today_visitors
       FROM page_views WHERE timestamp >= ${since}`,
      (err, row) => err ? reject(err) : resolve(row)
    );
  });

  const visitorsOverTime = new Promise((resolve, reject) => {
    db.all(
      `SELECT date(timestamp) as date, COUNT(DISTINCT visitor_id) as unique_visitors
       FROM page_views WHERE timestamp >= ${since}
       GROUP BY date(timestamp) ORDER BY date`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const browsers = new Promise((resolve, reject) => {
    db.all(
      `SELECT browser as name, COUNT(*) as count FROM page_views
       WHERE timestamp >= ${since} GROUP BY browser ORDER BY count DESC`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const operatingSystems = new Promise((resolve, reject) => {
    db.all(
      `SELECT os as name, COUNT(*) as count FROM page_views
       WHERE timestamp >= ${since} GROUP BY os ORDER BY count DESC`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const devices = new Promise((resolve, reject) => {
    db.all(
      `SELECT device_type as name, COUNT(*) as count FROM page_views
       WHERE timestamp >= ${since} GROUP BY device_type ORDER BY count DESC`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const locations = new Promise((resolve, reject) => {
    db.all(
      `SELECT country, region, city, COUNT(*) as count FROM page_views
       WHERE country IS NOT NULL AND timestamp >= ${since}
       GROUP BY country, region, city ORDER BY count DESC LIMIT 25`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const networks = new Promise((resolve, reject) => {
    db.all(
      `SELECT asn, isp, org, COUNT(*) as count FROM page_views
       WHERE (org IS NOT NULL OR asn IS NOT NULL) AND timestamp >= ${since}
       GROUP BY COALESCE(asn, org) ORDER BY count DESC LIMIT 25`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const proxyStats = new Promise((resolve, reject) => {
    db.get(
      `SELECT
         SUM(CASE WHEN is_proxy = 1 THEN 1 ELSE 0 END) as proxy_count,
         SUM(CASE WHEN is_hosting = 1 THEN 1 ELSE 0 END) as hosting_count
       FROM page_views WHERE timestamp >= ${since}`,
      (err, row) => err ? reject(err) : resolve(row)
    );
  });

  const timezones = new Promise((resolve, reject) => {
    db.all(
      `SELECT timezone as name, COUNT(*) as count FROM page_views
       WHERE timezone IS NOT NULL AND timezone != '' AND timestamp >= ${since}
       GROUP BY timezone ORDER BY count DESC LIMIT 20`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  Promise.all([summary, visitorsOverTime, browsers, operatingSystems, devices, locations, networks, proxyStats, timezones])
    .then(([s, chart, brows, oses, devs, locs, nets, proxy, tzs]) => {
      res.json({
        summary: {
          unique_visitors: s.unique_visitors,
          total_sessions: s.total_sessions,
          today_visitors: s.today_visitors,
          proxy_count: proxy?.proxy_count ?? 0,
          hosting_count: proxy?.hosting_count ?? 0,
        },
        visitors_over_time: chart,
        browsers: brows,
        os: oses,
        devices: devs,
        locations: locs,
        networks: nets,
        timezones: tzs,
      });
    })
    .catch(() => res.status(500).json({ error: 'Database error' }));
});

// Admin analytics — visitor profiles (per-visitor drill-down)
app.get('/api/admin/analytics/visitor-profiles', adminLimiter, requireAdmin, (req, res) => {
  const days = parseInt(req.query.days) || 30;
  const since = `datetime('now', '-${days} days')`;

  db.all(
    `SELECT
       pv.visitor_id,
       COUNT(*)                        AS visit_count,
       COUNT(DISTINCT pv.page)         AS unique_pages,
       MIN(pv.timestamp)               AS first_seen,
       MAX(pv.timestamp)               AS last_seen,
       MAX(pv.country)                 AS country,
       MAX(pv.region)                  AS region,
       MAX(pv.city)                    AS city,
       MAX(pv.asn)                     AS asn,
       MAX(pv.isp)                     AS isp,
       MAX(pv.org)                     AS org,
       MAX(pv.browser)                 AS browser,
       MAX(pv.os)                      AS os,
       MAX(pv.device_type)             AS device_type,
       MAX(pv.timezone)                AS timezone,
       MAX(pv.traffic_type)            AS traffic_type,
       CASE WHEN ev.visitor_id IS NOT NULL THEN 1 ELSE 0 END AS is_excluded,
       ev.label                        AS exclusion_label
     FROM page_views pv
     LEFT JOIN excluded_visitors ev ON pv.visitor_id = ev.visitor_id
     WHERE pv.visitor_id IS NOT NULL
       AND pv.timestamp >= ${since}
     GROUP BY pv.visitor_id
     ORDER BY last_seen DESC
     LIMIT 200`,
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json(rows);
    }
  );
});

app.get('/api/admin/analytics/visitor-profiles/:id', adminLimiter, requireAdmin, (req, res) => {
  const days = parseInt(req.query.days) || 30;
  const since = `datetime('now', '-${days} days')`;

  db.all(
    `SELECT
       pv.page,
       COUNT(*) as views,
       MAX(pv.timestamp) as last_seen,
       (SELECT ROUND(AVG(duration_seconds))
        FROM page_durations
        WHERE visitor_id = pv.visitor_id AND page = pv.page AND timestamp >= ${since}
       ) as avg_duration_seconds
     FROM page_views pv
     WHERE pv.visitor_id = ? AND pv.timestamp >= ${since}
     GROUP BY pv.page ORDER BY views DESC`,
    [req.params.id],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json(rows);
    }
  );
});

// Admin analytics — threats dashboard
app.get('/api/admin/analytics/threats', adminLimiter, requireAdmin, (req, res) => {
  const days = parseInt(req.query.days) || 30;
  const since = `datetime('now', '-${days} days')`;

  const trafficTypes = new Promise((resolve, reject) => {
    db.all(
      `SELECT traffic_type as name, COUNT(*) as count FROM page_views
       WHERE timestamp >= ${since}
       GROUP BY traffic_type ORDER BY count DESC`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const scanSummary = new Promise((resolve, reject) => {
    db.all(
      `SELECT path, COUNT(*) as count, MAX(timestamp) as last_seen
       FROM scan_attempts
       WHERE timestamp >= ${since}
       GROUP BY path ORDER BY count DESC LIMIT 25`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const scanRecent = new Promise((resolve, reject) => {
    db.all(
      `SELECT path, method, user_agent, country, asn, org, timestamp
       FROM scan_attempts
       WHERE timestamp >= ${since}
       ORDER BY timestamp DESC LIMIT 100`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const scanOrigins = new Promise((resolve, reject) => {
    db.all(
      `SELECT asn, org, country, COUNT(*) as count
       FROM scan_attempts
       WHERE timestamp >= ${since} AND asn IS NOT NULL
       GROUP BY asn ORDER BY count DESC LIMIT 20`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  const suspiciousOrgs = new Promise((resolve, reject) => {
    db.all(
      `SELECT asn, isp, org, country, COUNT(*) as count FROM page_views
       WHERE timestamp >= ${since}
         AND (traffic_type IN ('scanner', 'headless', 'suspicious') OR is_hosting = 1 OR is_proxy = 1)
       GROUP BY asn ORDER BY count DESC LIMIT 20`,
      (err, rows) => err ? reject(err) : resolve(rows)
    );
  });

  Promise.all([trafficTypes, scanSummary, scanRecent, scanOrigins, suspiciousOrgs])
    .then(([types, scanPaths, recentScans, origins, suspicious]) => {
      res.json({
        traffic_types: types,
        scan_paths: scanPaths,
        recent_scans: recentScans,
        scan_origins: origins,
        suspicious_orgs: suspicious,
      });
    })
    .catch(() => res.status(500).json({ error: 'Database error' }));
});

// JSON error handler for errors Express catches (sync throws, rejected promises, body parse errors)
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error('Unhandled route error:', err);
  if (res.headersSent) return;
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Bad request' });
});

// Start server
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
