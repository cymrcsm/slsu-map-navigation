const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const db = require('./database');
const overrides = require('./db/overrides');
const usageLog = require('./db/usage-log');

const app = express();
app.disable('x-powered-by');   // do not tell every visitor what the server runs
const PORT = process.env.PORT || 3000;

// Base URL a phone on the kiosk's Wi-Fi should use to reach this server. Set
// KIOSK_PUBLIC_URL in production (e.g. https://10.42.0.1:3443); the auto-detected
// LAN address is a best-effort fallback for development.
function detectLanBaseUrl(scheme, port) {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return `${scheme}://${net.address}:${port}`;
    }
  }
  return `${scheme}://localhost:${port}`;
}

// HTTPS is only needed to test live GPS on a physical phone (browsers block
// geolocation on plain http to a LAN IP). On a laptop, http://localhost is a
// secure context already. Drop certs/key.pem + certs/cert.pem to enable it -
// see docs/PHONE-HANDOFF.md for the one-line mkcert / openssl command.
const CERT_DIR = path.join(__dirname, 'certs');
let tlsOptions = null;
try {
  tlsOptions = {
    key: fs.readFileSync(path.join(CERT_DIR, 'key.pem')),
    cert: fs.readFileSync(path.join(CERT_DIR, 'cert.pem'))
  };
} catch (err) { /* no certs: HTTP only */ }

// When the phone QR's certificate runs out, phones get a full-page warning and
// most visitors stop there. Days left, for the admin panel's Usage log line
// (warned from 21 days) and a line in the server log at start.
function certDaysLeft() {
  if (!tlsOptions) return null;
  try {
    const until = new Date(new crypto.X509Certificate(tlsOptions.cert).validTo);
    return Math.floor((until - Date.now()) / 86400000);
  } catch (err) { return null; }
}
if (certDaysLeft() !== null && certDaysLeft() <= 21) {
  console.warn('⚠  The HTTPS certificate ' + (certDaysLeft() < 0 ? 'has EXPIRED' : 'expires in ' + certDaysLeft() + ' days') +
               ' - renew it (docs/KIOSK-DEPLOY.md, Part H).');
}
const HTTPS_PORT = Number(process.env.HTTPS_PORT || (Number(PORT) + 443));

// The trusted name the phone resolves to the kiosk (see docs/KIOSK-DEPLOY.md).
// tools/install-cert.mjs writes certs/hostname from the cert, so `npm start`
// picks it up with no env var; KIOSK_HOSTNAME overrides it.
function certHostname() {
  try { return fs.readFileSync(path.join(CERT_DIR, 'hostname'), 'utf8').trim() || null; }
  catch (err) { return null; }
}
const KIOSK_HOSTNAME = process.env.KIOSK_HOSTNAME || certHostname();

// The kiosk's OWN address, used for the "no mobile data" fallback QR (a phone on
// the kiosk Wi-Fi reaches /go/<slug> here). With a cert + hostname it's
// https://<hostname>, port dropped on 443.
function kioskLocalUrl() {
  if (process.env.KIOSK_PUBLIC_URL) return process.env.KIOSK_PUBLIC_URL;
  if (KIOSK_HOSTNAME && tlsOptions) {
    return HTTPS_PORT === 443
      ? `https://${KIOSK_HOSTNAME}`
      : `https://${KIOSK_HOSTNAME}:${HTTPS_PORT}`;
  }
  return detectLanBaseUrl(tlsOptions ? 'https' : 'http', tlsOptions ? HTTPS_PORT : PORT);
}
const LOCAL_URL = kioskLocalUrl().replace(/\/+$/, '');

// The public static copy (GitHub Pages / Vercel — tools/build-web.mjs). When set
// it becomes the primary QR (?d=<slug> form); any phone with internet can open
// it. Source: KIOSK_WEB_URL, else a one-line `web-url` file beside server.js
// (same idea as certs/hostname). Unset -> the kiosk's own address is the only QR.
function webUrlSource() {
  if (process.env.KIOSK_WEB_URL) return process.env.KIOSK_WEB_URL;
  try { return fs.readFileSync(path.join(__dirname, 'web-url'), 'utf8').trim() || null; }
  catch (err) { return null; }
}
const WEB_URL = (webUrlSource() || '').replace(/\/+$/, '') || null;

const WIFI_SSID = process.env.KIOSK_WIFI_SSID || 'SLSU-Kiosk-Map';
// Shown under the offline QR so visitors can join the kiosk's Wi-Fi first. The
// same default as deploy/kiosk-ap.sh; set KIOSK_WIFI_PASSWORD to match if that
// was changed, or to an empty string for an open network.
const WIFI_PASSWORD = process.env.KIOSK_WIFI_PASSWORD !== undefined ? process.env.KIOSK_WIFI_PASSWORD : 'slsu-campus';


// A second line of defence for every page: only the kiosk's own scripts may run
// (no inline or injected ones), nothing is loaded from elsewhere, the pages
// cannot be framed by another site, and files are taken as the type they say.
// Inline style attributes stay allowed - Leaflet positions the map with them.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'"
].join('; ');
// calibrate.html, a set-up tool used with internet, lines the drawing up over
// live OpenStreetMap tiles: those tile servers are allowed on that page only.
const CSP_CALIBRATE = CSP.replace("img-src 'self' data: blob:", "img-src 'self' data: blob: https://*.tile.openstreetmap.org");
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': req.path === '/calibrate.html' ? CSP_CALIBRATE : CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer'
  });
  next();
});

// One device on the Wi-Fi cannot keep the server (one process on the Pi) busy
// enough to slow the kiosk for the person using it: 600 requests a minute -
// a phone opening its hand-off page and zooming about uses a fraction of that.
// The kiosk itself is not limited.
const DEVICE_PER_MINUTE = 600;
const deviceHits = new Map();       // ip -> { minute, n }
app.use((req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  if (isLoopback(ip)) return next();
  const minute = Math.floor(Date.now() / 60000);
  const hit = deviceHits.get(ip);
  if (!hit || hit.minute !== minute) {
    if (deviceHits.size > 2000) deviceHits.clear();   // never grows without bound
    deviceHits.set(ip, { minute, n: 1 });
  } else if (++hit.n > DEVICE_PER_MINUTE) {
    return res.status(429).set('Retry-After', '60').json({ error: 'Too many requests. Try again in a minute.' });
  }
  next();
});

// No CORS headers: only the kiosk's own pages (same origin) call this API, so
// a web page from anywhere else cannot read from it or write to it.
// Bodies are read only after the per-device limit above (a device over it costs
// no parsing), and /api/log reads its own, smaller ones (64 kb, below).
const jsonBody = express.json({ limit: '100kb' });
app.use((req, res, next) => (req.path === '/api/log' ? next() : jsonBody(req, res, next)));

// OS "is there internet?" probes. The kiosk's dnsmasq points the probe domains
// at this server (deploy/dnsmasq.conf), and answering them as expected stops the
// phone showing "Wi-Fi has no internet" when it joins the kiosk network.
app.get(['/generate_204', '/gen_204'], (req, res) => res.status(204).end());          // Android
app.get('/ncsi.txt', (req, res) => res.type('text/plain').send('Microsoft NCSI'));     // Windows
app.get('/connecttest.txt', (req, res) => res.type('text/plain').send('Microsoft Connect Test'));
app.get(['/hotspot-detect.html', '/library/test/success.html'], (req, res) =>         // Apple
  res.type('html').send('<HTML><HEAD><TITLE>Success</TITLE></HEAD><BODY>Success</BODY></HTML>'));

// Map tiles and the vendored libraries do not change between deploys, so the
// browser may keep them instead of asking again (max-age=0, express's default,
// made every tile scrolled back into view a request the Pi had to answer).
// The kiosk browser's cache is in RAM and is emptied whenever the browser
// restarts (deploy/kiosk-browser.sh), so rebuilt floor tiles still show after
// a deploy; they get a day all the same, the street map and libraries a month.
const keep = (dir, maxAge) =>
  app.use('/' + dir, express.static(path.join(__dirname, 'public', dir), { maxAge }));
keep('tiles', '30d');
keep('vendor', '30d');
keep('floor-tiles', '1d');

app.use(express.static(path.join(__dirname, 'public')));

const route = handler => (req, res) => {
  Promise.resolve(handler(req, res)).catch(err => {
    console.error(`${req.method} ${req.originalUrl} failed:`, err.message);
    // our own messages (status 4xx: "Wrong authorization code", a missing field)
    // are shown; an unexpected failure (a database error) is not described
    const status = err.status || 500;
    if (res.headersSent) return res.end();      // e.g. a streamed export cut short
    res.status(status).json({ error: status < 500 ? err.message : 'Server error.' });
  });
};

// ==========================================
// ADMIN: EDITING THE MAP
// ==========================================
//
// The authorization code lives here and is never sent to the browser. Every
// change to the map is checked against it on this side, so a tampered page or a
// hand-made request cannot alter anything - unlike the old localStorage layer,
// where the browser owned the data outright.

const ADMIN_CODE = process.env.KIOSK_ADMIN_CODE || '@dm1n123';
if (!process.env.KIOSK_ADMIN_CODE) {
  console.warn('⚠  KIOSK_ADMIN_CODE is not set; falling back to the built-in default.');
  console.warn('   Set it before deploying:  KIOSK_ADMIN_CODE="something-else" npm start');
} else if (ADMIN_CODE.length < 10) {
  console.warn('⚠  KIOSK_ADMIN_CODE is shorter than 10 characters; a longer code (with digits or symbols) is much harder to guess.');
}

// Guessing is throttled per client so the code cannot simply be enumerated.
// On the kiosk's own screen (loopback) a wrong-code lockout is 1 minute: a
// curious visitor tapping the logo should not keep the admin out for long.
// Any other device on the Wi-Fi is locked out for 5.
const MAX_TRIES = 5;
const LOCKOUT_MS = 5 * 60 * 1000;
const KIOSK_LOCKOUT_MS = 60 * 1000;
const attempts = new Map();

function throttle(ip) {
  const rec = attempts.get(ip);
  if (!rec) return null;
  if (Date.now() > rec.until) { attempts.delete(ip); return null; }
  if (rec.count < MAX_TRIES) return null;
  return Math.ceil((rec.until - Date.now()) / 1000);
}

// The Wi-Fi hands out 151 addresses, and a device can take a new one, so the
// per-device limit alone would allow guesses spread over many addresses. All
// devices on the Wi-Fi together get 20 wrong codes in 10 minutes; past that,
// admin from the Wi-Fi closes for 15 minutes. The kiosk screen is not affected.
const WIFI_MAX_FAILURES = 20;
const WIFI_WINDOW_MS = 10 * 60 * 1000;
const WIFI_CLOSED_MS = 15 * 60 * 1000;
let wifiFailures = [];               // times of recent wrong codes from the Wi-Fi
let wifiClosedUntil = 0;

function wifiAdminClosed() {
  return Date.now() < wifiClosedUntil ? Math.ceil((wifiClosedUntil - Date.now()) / 1000) : null;
}

function noteFailure(ip) {
  const rec = attempts.get(ip) || { count: 0, until: 0 };
  rec.count += 1;
  rec.until = Date.now() + (isLoopback(ip) ? KIOSK_LOCKOUT_MS : LOCKOUT_MS);
  attempts.set(ip, rec);
  if (attempts.size > 2000) attempts.clear();   // never grows without bound
  if (!isLoopback(ip)) {
    const now = Date.now();
    wifiFailures = wifiFailures.filter(t => now - t < WIFI_WINDOW_MS);
    wifiFailures.push(now);
    if (wifiFailures.length >= WIFI_MAX_FAILURES) {
      wifiClosedUntil = now + WIFI_CLOSED_MS;
      wifiFailures = [];
      console.warn('⚠  ' + WIFI_MAX_FAILURES + ' wrong admin codes from the Wi-Fi in 10 minutes: admin from the Wi-Fi closed for 15 minutes.');
    }
  }
}

// Constant-time so the comparison cannot be timed character by character -
// on fixed-length digests, so not even the code's length shows in the timing.
const ADMIN_DIGEST = crypto.createHash('sha256').update(ADMIN_CODE, 'utf8').digest();
function codeMatches(supplied) {
  const a = crypto.createHash('sha256').update(String(supplied || '').slice(0, 256), 'utf8').digest();
  return crypto.timingSafeEqual(a, ADMIN_DIGEST);
}

function requireAdmin(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  // The code may only travel where it cannot be read on the way: from the
  // kiosk's own screen, or over HTTPS. The kiosk Wi-Fi's password is public, so
  // anyone on it could capture plain http and read the code from it.
  if (!isLoopback(ip) && !req.secure) {
    return res.status(403).json({ error: 'Use the kiosk screen, or the kiosk https address, for admin tasks.' });
  }
  const closed = isLoopback(ip) ? null : wifiAdminClosed();
  if (closed !== null) {
    return res.status(429).json({ error: `Admin from the Wi-Fi is paused after too many wrong codes. Try again in ${closed}s, or use the kiosk screen.` });
  }
  const wait = throttle(ip);
  if (wait !== null) {
    return res.status(429).json({ error: `Too many attempts. Try again in ${wait}s.` });
  }
  if (!codeMatches(req.get('X-Admin-Code'))) {
    noteFailure(ip);
    return res.status(401).json({ error: 'Wrong authorization code.' });
  }
  attempts.delete(ip);
  next();
}

const REQUIRED_FIELDS = ['name', 'acronym', 'floor', 'building', 'categories', 'coords'];
const FLOORS = ['Ground Floor', '2nd Floor', '3rd Floor'];   // the levels of public/js/walkpaths.js

function cleanPayload(body, { partial } = {}) {
  const out = {};
  if (typeof body.name === 'string' && body.name.trim()) out.name = body.name.trim().slice(0, 160);
  if (typeof body.acronym === 'string') out.acronym = body.acronym.trim().slice(0, 32);
  // one of the floors the map has: a misspelt floor would hide the place
  if (typeof body.floor === 'string' && FLOORS.includes(body.floor.trim())) out.floor = body.floor.trim();
  if (typeof body.building === 'string' && body.building.trim()) out.building = body.building.trim().slice(0, 160);
  if (Array.isArray(body.categories)) {
    out.categories = body.categories.filter(c => typeof c === 'string' && /^[a-z0-9-]{1,40}$/.test(c) && c !== 'all').slice(0, 24);
  }
  if (Array.isArray(body.coords) && body.coords.length === 2 &&
      body.coords.every(n => typeof n === 'number' && isFinite(n)) &&
      body.coords[0] >= 0 && body.coords[0] <= 320 && body.coords[1] >= 0 && body.coords[1] <= 570) {   // on the map
    out.coords = [body.coords[0], body.coords[1]];
  }
  if (!partial) {
    const missing = REQUIRED_FIELDS.filter(k => out[k] === undefined);
    if (missing.length) {
      throw Object.assign(new Error('Missing or invalid: ' + missing.join(', ')), { status: 400 });
    }
  } else if (!Object.keys(out).length) {
    throw Object.assign(new Error('Nothing to update.'), { status: 400 });
  }
  return out;
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,80}$/;

// Read is open: the kiosk needs these to draw the map before anyone signs in.
app.get('/api/overrides', route(async (req, res) => {
  res.json(await overrides.snapshot());
}));

app.post('/api/admin/verify', requireAdmin, (req, res) => res.json({ ok: true }));

// The usage log (db/usage-log.js): the kiosk page and the kiosk-served phone
// page send batches of anonymous events; only the admin can read them back.
//
// Anyone on the kiosk Wi-Fi can reach this without a code, so it trusts little:
// - the kiosk's own events only come from the kiosk itself (its browser opens
//   http://127.0.0.1/): from anywhere else a batch counts as a phone's;
// - a phone may only say it opened a hand-off (phone-open), one event a time;
// - each device gets a few requests a minute, the kiosk itself more.
// The study data cannot be padded with made-up sessions, nor the Pi's storage
// filled by a script; db/usage-log.js also stops at a size ceiling.
const LOG_PER_MINUTE = { kiosk: 120, phone: 6 };
const logHits = new Map();          // ip -> { minute, n }
const isLoopback = ip => /^(::1|127\.|::ffff:127\.)/.test(String(ip || ''));
let lastPageAlive = Date.now();     // the kiosk page's heartbeat (watchdog, below)

app.post('/api/log', express.json({ limit: '64kb' }), route(async (req, res) => {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const fromKiosk = isLoopback(ip);
  const minute = Math.floor(Date.now() / 60000);
  const hit = logHits.get(ip);
  if (!hit || hit.minute !== minute) logHits.set(ip, { minute, n: 1 });
  else if (++hit.n > LOG_PER_MINUTE[fromKiosk ? 'kiosk' : 'phone']) return res.status(429).end();
  if (logHits.size > 2000) logHits.clear();      // never grows without bound

  let events = req.body && req.body.events;
  if (!Array.isArray(events)) return res.status(204).end();
  if (fromKiosk) {
    if (events.some(e => e && (e.type === 'page-alive' || e.type === 'page-load'))) lastPageAlive = Date.now();
    await usageLog.record('kiosk', events);
  } else {
    // a phone may only report a hand-off: a place id or bldg:<building>, and
    // the 6-character code of the QR it came from - nothing else it sends is kept
    events = events.filter(e => e && e.type === 'phone-open').slice(0, 1).map(e => {
      const d = e.data || {};
      return { type: 'phone-open', ts: e.ts, data: {
        id: typeof d.id === 'string' && /^[A-Za-z0-9][\w:.,;()' -]{0,119}$/.test(d.id) ? d.id : '',
        h: typeof d.h === 'string' && /^[a-z0-9]{6}$/.test(d.h) ? d.h : ''
      } };
    });
    await usageLog.record('phone', events);
  }
  res.status(204).end();
}));

// For deploy/kiosk-browser.sh: how long since the kiosk page last said it is
// alive. A tab that crashed ("Aw, Snap!") stops saying so while the browser
// itself keeps running; the launcher then restarts the browser. Kiosk only.
app.get('/api/kiosk-page-age', (req, res) => {
  if (!isLoopback(req.ip || req.socket.remoteAddress)) return res.status(404).end();
  res.json({ seconds: Math.round((Date.now() - lastPageAlive) / 1000) });
});
app.get('/api/admin/logs/summary', requireAdmin, route(async (req, res) => {
  res.json(Object.assign(await usageLog.summary(), { certDaysLeft: certDaysLeft() }));
}));
app.get('/api/admin/logs.csv', requireAdmin, route(async (req, res) => {
  const stamp = new Date().toISOString().slice(0, 10);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', 'attachment; filename="kiosk-usage-log-' + stamp + '.csv"');
  // sent row by row (db/usage-log.js streamCsv), not built in memory first
  await usageLog.streamCsv(text => res.write(text));
  res.end();
}));
usageLog.startServerHeartbeat();

app.post('/api/locations', requireAdmin, route(async (req, res) => {
  const body = req.body || {};
  if (typeof body.id !== 'string' || !SLUG.test(body.id)) {
    return res.status(400).json({ error: 'Invalid id.' });
  }
  const place = Object.assign({ id: body.id, custom: true }, cleanPayload(body));
  await overrides.addCustom(place);
  res.status(201).json(place);
}));

app.patch('/api/locations/:id', requireAdmin, route(async (req, res) => {
  const id = req.params.id;
  if (!SLUG.test(id)) return res.status(400).json({ error: 'Invalid id.' });
  const fields = cleanPayload(req.body || {}, { partial: true });
  const saved = await overrides.editLocation(id, fields, (await overrides.kindOf(id)) === 'custom');
  res.json({ id, fields: saved });
}));

app.delete('/api/locations/:id', requireAdmin, route(async (req, res) => {
  const id = req.params.id;
  if (!SLUG.test(id)) return res.status(400).json({ error: 'Invalid id.' });
  const result = await overrides.removeLocation(id, (await overrides.kindOf(id)) === 'custom');
  res.json(Object.assign({ id }, result));
}));

// Where the kiosk stands, set from the admin panel ("Set current kiosk
// position"). Read back through GET /api/overrides as `kiosk`. Drawing units:
// the 320 x 570 frame of public/js/georef.js; level is the floor index.
app.put('/api/kiosk-position', requireAdmin, route(async (req, res) => {
  const body = req.body || {};
  const [x, y] = Array.isArray(body.coords) ? body.coords.map(Number) : [];
  const level = Number(body.level);
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 320 || y < 0 || y > 570) {
    return res.status(400).json({ error: 'Invalid kiosk coordinates.' });
  }
  if (!Number.isInteger(level) || level < 0 || level > 2) {
    return res.status(400).json({ error: 'Invalid floor.' });
  }
  const position = { coords: [Math.round(x * 10) / 10, Math.round(y * 10) / 10], level };
  await overrides.setKioskPosition(position);
  res.json(position);
}));

app.post('/api/overrides/reset', requireAdmin, route(async (req, res) => {
  res.json({ cleared: await overrides.reset() });
}));

app.get('/api/categories', route(async (req, res) => {
  const data = await db.getCategories();
  res.json({ count: data.length, data });
}));

app.get('/api/buildings', route(async (req, res) => {
  const data = await db.getBuildings();
  res.json({ count: data.length, data });
}));

app.get('/api/locations', route(async (req, res) => {
  const { category, building, limit } = req.query;
  const data = await db.getLocations({
    category,
    building,
    limit: Math.max(1, Math.min(parseInt(limit, 10) || 500, 1000))   // a negative LIMIT is no limit to SQLite
  });
  res.json({ count: data.length, data });
}));

app.get('/api/locations/:id', route(async (req, res) => {
  const row = await db.getLocation(req.params.id);
  if (!row) return res.status(404).json({ error: 'Location not found' });
  res.json(row);
}));

app.get('/api/search', route(async (req, res) => {
  // at most 100 characters: the kiosk's box takes 60, and nobody needs more
  const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
  if (!q || !String(q).trim()) {
    return res.status(400).json({ error: 'Query parameter "q" is required' });
  }
  const results = await db.searchLocations(q, {
    category: req.query.category,
    limit: Math.max(1, Math.min(parseInt(req.query.limit, 10) || 10, 50))
  });
  res.json({ query: q, match_count: results.length, results });
}));

app.get('/api/health', route(async (req, res) => {
  res.json({ status: 'ok', ...(await db.getStats()) });
}));

// Client config for the phone hand-off QR code (see /go/:slug below).
app.get('/api/config', (req, res) => {
  res.json({
    webUrl: WEB_URL,          // public static site, ?d=<slug> form (may be null)
    localUrl: LOCAL_URL,      // this kiosk, /go/<slug> form — the offline fallback
    wifiSsid: WIFI_SSID,
    wifiPassword: WIFI_PASSWORD,
    https: !!tlsOptions
  });
});

// Unknown /api/* paths fail as JSON, not as the SPA shell.
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `No such endpoint: ${req.method} ${req.path}` });
});

// Phone hand-off page. The kiosk QR points here as
//   /go/<location-slug>?from=<x>,<y>
// and js/mobile.js reads the slug and the kiosk origin from the URL.
app.get('/go/:slug', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'mobile.html'));
});

// Floor tiles that would be fully transparent are never written
// (tools/build-floor-tiles.mjs), so asking for one is a plain 404 rather
// than the app page; the kiosk draws nothing there.
// Cached like the tiles themselves, so the browser does not ask again for the
// same empty square each time it scrolls back into view.
app.use('/floor-tiles', (req, res) => res.set('Cache-Control', 'public, max-age=86400').status(404).end());

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Last: any error not answered above - a malformed or oversized request body,
// a failure inside Express - gets a short JSON reply. Express's own error page
// would show a stack trace with the server's folders and library versions.
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error(`${req.method} ${req.originalUrl} failed:`, err.message);
  if (res.headersSent) return next(err);
  res.status(status).json({
    error: status === 413 ? 'Request too large.' : status < 500 ? 'Bad request.' : 'Server error.'
  });
});

// Connections: a request must arrive within 15 s (headers) and finish within
// 30 s (checked every 5 s; Node's default is 30), and one device on the Wi-Fi
// may hold at most 40 connections at once - so
// a phone opening hundreds of slow connections cannot use up the Pi's and leave
// the kiosk's own map without its tiles. The kiosk itself is not limited.
const MAX_CONNECTIONS_PER_DEVICE = 40;
const openConnections = new Map();   // ip -> count, over both servers
function harden(server) {
  server.headersTimeout = 15 * 1000;
  server.requestTimeout = 30 * 1000;
  server.on('connection', socket => {
    const ip = socket.remoteAddress || 'unknown';
    if (isLoopback(ip)) return;
    const n = (openConnections.get(ip) || 0) + 1;
    if (n > MAX_CONNECTIONS_PER_DEVICE) { socket.destroy(); return; }
    openConnections.set(ip, n);
    socket.once('close', () => {
      const left = (openConnections.get(ip) || 1) - 1;
      if (left > 0) openConnections.set(ip, left); else openConnections.delete(ip);
    });
  });
  return server;
}

harden(http.createServer({ connectionsCheckingInterval: 5000 }, app)).listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 SLSU Kiosk Server running on http://localhost:${PORT}`);
  if (WEB_URL) console.log(`   Phone QR (any phone):   ${WEB_URL}/?d=<slug>`);
  console.log(`   Phone QR (kiosk Wi-Fi): ${LOCAL_URL}/go/<slug>   (Wi-Fi: ${WIFI_SSID})`);
  if (!tlsOptions) {
    console.log('   No certs/ — the kiosk-Wi-Fi QR is plain http, so its live GPS dot is off. See docs/KIOSK-DEPLOY.md.');
  }
});

if (tlsOptions) {
  harden(https.createServer(Object.assign({ connectionsCheckingInterval: 5000 }, tlsOptions), app)).listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log(`🔒 HTTPS on port ${HTTPS_PORT}`);
  });
}

// Ctrl+C, and systemd stopping or restarting the service (SIGTERM): the
// databases are closed before the process ends.
const shutDown = async () => {
  try { await db.close(); await overrides.close(); } catch (err) { /* ending anyway */ }
  process.exit(0);
};
process.on('SIGINT', shutDown);
process.on('SIGTERM', shutDown);
