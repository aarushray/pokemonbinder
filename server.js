// Serves the site and the designer upload API. No dependencies: run with `node server.js`.
//
// Layout: public/ holds everything the browser loads (HTML pages, css/, js/). Only public/ and
// designs/ are served, so this file, package.json and .data/ never are.
//
// Data lives in designs/designs.json: { designs: [...], collections: [{ id, name, subclasses }],
// settings: { storeDiscount, bannerText, unavailable, featured } }. Discounts are whole percentages (0 = none).
// settings.unavailable lists, per binder type, the colours not in stock: { '9-pocket': ['#395143'] }.
// Customers can still order those colours, as pre-orders (order lines get preorder: true).
// settings.featured lists design ids, in order, that the shop shows first on their page.
// A design on hand (one of a kind) gets soldOrderId once someone orders it, which hides it from the
// shop; cancelling that order (or "Put back on sale" on the admin page) clears it. It may also have
// `back`, a photo of the binder's back cover.
// A duo design is a pair of binders sold together: `duo: { art, color }` is the right-hand binder's
// artwork and default colour (the design's own art and colour are the left one's). Both binders are
// the same type, the price is for the pair, and customers pick each binder's colour.
// Collections are the shop's pages. Each design belongs to one page (`page`, a collection id) and
// may be tagged with some of that page's subclasses (`subclasses`), which the shop uses as filters.
//
// Contact-form messages are saved in .data/messages.json. The dot folder is never served to
// browsers and is ignored by git, so customers' details stay on this computer. Stock counts typed on
// the admin page are kept there too, in .data/inventory.json, and so are the admin's private notes on
// orders (.data/order-notes.json), which never reach customers.
//
// Customer orders live in Supabase. The admin Orders page reads them through this server using the
// Supabase secret (service_role) key from the git-ignored .env file; that key never reaches a browser.
//
// Checkout: customers' orders are priced and saved here (POST /api/checkout), never by the browser,
// so prices can't be altered. The order is stored in Supabase with the service_role key. Customers
// then pay with the shop's PayNow QR code and upload proof (pay.html), which you check and mark paid.
//
// Admin actions (upload/edit/delete designs, add/remove pages, read messages, manage orders) need
// an admin account: a site account logged in with Supabase whose app_metadata has role "admin"
// (granted with SQL; see supabase/schema.sql). The admin pages send the account's access token.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;

// Settings from .env (KEY=value lines; # comments). Real environment variables take precedence.
try {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {
  // No .env file: that's fine until the Orders page is needed.
}
const PUBLIC_DIR = path.join(ROOT, 'public');
// Where designs and messages are saved. Locally that's the project folder; on a host whose normal
// disk is wiped on every deploy (e.g. Render), set STORAGE_DIR to a persistent disk (/var/data).
const STORAGE_DIR = process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : '';
const REPO_DESIGNS_DIR = path.join(ROOT, 'designs');
const DESIGNS_DIR = STORAGE_DIR ? path.join(STORAGE_DIR, 'designs') : REPO_DESIGNS_DIR;
const DB_FILE = path.join(DESIGNS_DIR, 'designs.json');
const DATA_DIR = STORAGE_DIR ? path.join(STORAGE_DIR, '.data') : path.join(ROOT, '.data');
const MESSAGES_FILE = path.join(DATA_DIR, 'messages.json');
const INVENTORY_FILE = path.join(DATA_DIR, 'inventory.json');
const NOTES_FILE = path.join(DATA_DIR, 'order-notes.json');
const PORT = Number(process.env.PORT) || 3000;
const MAX_BODY = 40 * 1024 * 1024;

const { TYPES: BINDER_TYPES, COLORS: BINDER_COLORS, shippingOptions } = require('./public/js/catalog.js');

// Supabase project URL: from .env, or the one the website already uses (public/js/supabase-config.js).
const SUPABASE_URL = (process.env.SUPABASE_URL || (() => {
  try {
    return /url:\s*'([^']+)'/.exec(fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'supabase-config.js'), 'utf8'))[1];
  } catch {
    return '';
  }
})()).replace(/\/+$/, '');
const SUPABASE_SECRET = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const DEFAULT_COLLECTIONS = [
  { id: 'pokemon', name: 'Pokémon' },
  { id: 'one-piece', name: 'One Piece' },
];

function readDb() {
  let db;
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch {
    db = { designs: [] };
  }
  if (!Array.isArray(db.collections)) db.collections = DEFAULT_COLLECTIONS.map((c) => ({ ...c }));
  for (const c of db.collections) {
    c.subclasses = withBuiltIns(Array.isArray(c.subclasses) ? c.subclasses : []);
    delete c.pinned; // no longer used
  }
  if (!db.settings || typeof db.settings !== 'object') db.settings = {};
  if (!Number.isInteger(db.settings.storeDiscount)) db.settings.storeDiscount = 0;
  if (typeof db.settings.bannerText !== 'string') db.settings.bannerText = '';
  db.settings.unavailable = cleanStock(db.settings.unavailable);
  const ids = new Set(db.designs.map((d) => d.id));
  db.settings.featured = [...new Set(Array.isArray(db.settings.featured) ? db.settings.featured : [])].filter((id) => ids.has(id));
  return db;
}

// Names compare ignoring case, accents and extra spaces ("pokemon" = "Pokémon").
function normTag(s) {
  return String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Older designs had a `genre`, then free-text `tags`; turn them into a page plus subclasses.
function migrate() {
  const db = readDb();
  const legacy = { pokemon: 'Pokémon', 'one-piece': 'One Piece' };
  for (const d of db.designs) {
    if (!Array.isArray(d.tags) && !d.page) d.tags = [legacy[d.genre] || 'Pokémon'];
    if (Array.isArray(d.tags)) {
      const page = db.collections.find((c) => d.tags.some((t) => normTag(t) === normTag(c.name)));
      d.page = page ? page.id : null;
      d.subclasses = page ? d.tags.filter((t) => normTag(t) !== normTag(page.name)) : [];
      if (page) {
        for (const x of d.subclasses) {
          if (!page.subclasses.some((y) => normTag(y) === normTag(x))) page.subclasses.push(x);
        }
      }
    }
    if (!Array.isArray(d.subclasses)) d.subclasses = [];
    delete d.tags;
    delete d.genre;
    tagDuo(d);
  }
  writeDb(db);
}

function writeDb(db) {
  fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db, null, 2));
  fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}

// ─── Admin access ──────────────────────────────────────────────────────────────────────
// An admin is a logged-in account with app_metadata.role = "admin" and a confirmed email.
// Accounts can't change their own app_metadata, so the role can only be given with SQL or the
// service key. Checks are cached per token for a minute; repeated failures from one address are
// slowed down.
const adminCache = new Map(); // token -> { user, expires }
const failures = new Map(); // address -> { count, since }
const FAIL_LIMIT = 20;
const FAIL_WINDOW = 10 * 60 * 1000;

// Behind a hosting proxy the visitor's address is the last X-Forwarded-For entry (added by the
// proxy); earlier entries can be faked by the visitor.
const clientAddress = (req) => String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '';

function tooManyFailures(addr) {
  const f = failures.get(addr);
  if (!f) return false;
  if (Date.now() - f.since > FAIL_WINDOW) {
    failures.delete(addr);
    return false;
  }
  return f.count >= FAIL_LIMIT;
}

function recordFailure(addr) {
  const f = failures.get(addr);
  if (!f || Date.now() - f.since > FAIL_WINDOW) failures.set(addr, { count: 1, since: Date.now() });
  else f.count++;
}

// The admin making this request, or null after sending a 401 (not logged in), 403 (not an admin)
// or 429 (too many failed attempts).
async function requireAdmin(req, res) {
  const addr = clientAddress(req);
  const token = (/^Bearer (\S+)$/.exec(req.headers.authorization || '') || [])[1];
  const cached = token && adminCache.get(token);
  if (cached && cached.expires > Date.now()) return cached.user; // a verified admin is never blocked
  if (tooManyFailures(addr)) {
    sendJson(res, 429, { error: 'Too many attempts. Please wait a few minutes and try again.' });
    return null;
  }

  const user = token ? await customerFrom(req) : null;
  if (!user) {
    recordFailure(addr);
    sendJson(res, 401, { error: 'Please log in with an admin account.' });
    return null;
  }
  const isAdmin = user.app_metadata && user.app_metadata.role === 'admin' && user.email_confirmed_at;
  if (!isAdmin) {
    recordFailure(addr);
    sendJson(res, 403, { error: "This account isn't an admin." });
    return null;
  }
  if (adminCache.size > 500) adminCache.clear();
  adminCache.set(token, { user, expires: Date.now() + 60 * 1000 });
  return user;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req, max = MAX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error(max === MAX_BODY ? 'Upload too large (40 MB max)' : 'Message too long'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Writes a base64 image data URL into designs/ and returns its site-relative path.
function saveDataUrl(dataUrl, baseName) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw Object.assign(new Error('Images must be PNG, JPEG or WebP'), { status: 400 });
  const file = `${baseName}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  fs.writeFileSync(path.join(DESIGNS_DIR, file), Buffer.from(m[2], 'base64'));
  return `designs/${file}`;
}

// Deletes one of a design's image files (a path like designs/x-art.jpg).
function removeDesignFile(rel) {
  const file = path.join(DESIGNS_DIR, path.basename(rel));
  if (path.dirname(file) === DESIGNS_DIR) fs.rmSync(file, { force: true });
}

function slug(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'design';
}

// Validates the editable fields of a design; returns { error } or { fields }.
function validateFields(body, db) {
  const name = String(body.name || '').trim().slice(0, 80);
  const price = Math.round(Number(body.price) * 100) / 100;
  if (!name) return { error: 'Name is required' };
  if (!(price > 0 && price < 10000)) return { error: 'Price must be between 0 and 10000' };
  const type = BINDER_TYPES.find((t) => t.id === body.type);
  if (!type) return { error: 'Unknown binder type' };
  if (!type.colors.includes(body.color)) return { error: `That colour isn't available for the ${type.name}` };
  const cards = Number(body.cards);
  if (!Number.isInteger(cards) || cards < 1 || cards > 10000) return { error: 'Number of pockets must be a whole number from 1 to 10000' };
  const page = db.collections.find((c) => c.id === body.page);
  if (!page) return { error: 'Choose which page the design goes on' };
  // Keep only subclasses that exist on that page, spelled as the page spells them.
  const wanted = new Set(cleanNames(body.subclasses).map(normTag));
  const subclasses = page.subclasses.filter((s) => wanted.has(normTag(s)));
  const discount = parseDiscount(body.discount);
  if (discount === null) return { error: 'Discount must be a whole number from 0 to 90 (percent)' };
  if (discount > 0 && db.settings.storeDiscount > 0) {
    return { error: 'A storewide discount is on, so binders can\'t have their own discount. Set the storewide discount to 0 first.' };
  }
  if (body.color2 !== undefined && !type.colors.includes(body.color2)) return { error: `The second binder's colour isn't available for the ${type.name}` };
  return { fields: { name, price, color: body.color, type: type.id, cards, page: page.id, subclasses, discount }, color2: body.color2 };
}

// A discount percentage: blank means none (0); otherwise a whole number from 0 to 90. Null if invalid.
function parseDiscount(value) {
  if (value === undefined || value === null || value === '') return 0;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 90 ? n : null;
}

// Storewide discount for every shop design (custom designs are never discounted). Turning it on
// resets every design's own discount to 0, so the two never stack. bannerText is the sale message
// that scrolls across the top of the home page while the discount is on.
async function updateSettings(req, res) {
  const body = JSON.parse(await readBody(req));
  const storeDiscount = parseDiscount(body.storeDiscount);
  if (storeDiscount === null) return sendJson(res, 400, { error: 'Storewide discount must be a whole number from 0 to 90 (percent)' });
  const db = readDb();
  db.settings.storeDiscount = storeDiscount;
  if (body.bannerText !== undefined) db.settings.bannerText = String(body.bannerText).replace(/\s+/g, ' ').trim().slice(0, 160);
  if (storeDiscount > 0) for (const d of db.designs) d.discount = 0;
  writeDb(db);
  sendJson(res, 200, db.settings);
}

// Colour stock: { typeId: [colour ids not in stock] }, keeping only real types and their colours.
function cleanStock(input) {
  const out = {};
  for (const t of BINDER_TYPES) {
    const list = input && Array.isArray(input[t.id]) ? input[t.id].map(String) : [];
    const off = [...new Set(list)].filter((c) => t.colors.includes(c));
    if (off.length) out[t.id] = off;
  }
  return out;
}

const outOfStock = (db, type, color) => (db.settings.unavailable[type.id] || []).includes(color);

// PATCH /api/stock { unavailable: { typeId: [colour ids] } } (admin): which colours are out of stock.
async function updateStock(req, res) {
  const body = JSON.parse(await readBody(req, 64 * 1024));
  const db = readDb();
  db.settings.unavailable = cleanStock(body.unavailable);
  writeDb(db);
  sendJson(res, 200, { unavailable: db.settings.unavailable });
}

// Stock counts the admin types in: { typeId: { colourId: count } }, kept in .data/ so customers never
// see them. A colour with no count isn't tracked and its availability is set by hand.
function readInventory() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(INVENTORY_FILE, 'utf8'));
  } catch {
    raw = {};
  }
  const out = {};
  for (const t of BINDER_TYPES) {
    for (const c of t.colors) {
      const n = raw[t.id] && raw[t.id][c];
      if (Number.isInteger(n) && n >= 0) (out[t.id] = out[t.id] || {})[c] = n;
    }
  }
  return out;
}

// PATCH /api/inventory { type, color, count } (admin): sets one count (null clears it). A count of 0
// crosses the colour out in Colour availability; a count above 0 makes it available again.
async function updateInventory(req, res) {
  const body = JSON.parse(await readBody(req, 4 * 1024));
  const type = BINDER_TYPES.find((t) => t.id === body.type);
  if (!type || !type.colors.includes(body.color)) throw badRequest("That binder size doesn't come in that colour.");
  const count = body.count === null || body.count === '' ? null : Number(body.count);
  if (count !== null && !(Number.isInteger(count) && count >= 0 && count <= 99999)) throw badRequest('Stock must be a whole number from 0 to 99999.');
  const inventory = readInventory();
  const counts = inventory[type.id] || {};
  if (count === null) delete counts[body.color];
  else counts[body.color] = count;
  inventory[type.id] = counts;
  writeInventory(inventory);
  const db = readDb();
  if (count !== null) {
    crossOut(db, type.id, body.color, count === 0);
    writeDb(db);
  }
  sendJson(res, 200, { inventory: readInventory(), unavailable: db.settings.unavailable });
}

// PUT /api/inventory { counts: { typeId: { colourId: count } } } (admin): replaces every count at once,
// e.g. after a stocktake. Each binder size and colour not in `counts` is set to 0, so every colour is
// tracked; colours at 0 are crossed out and the rest made available.
async function replaceInventory(req, res) {
  const { counts } = JSON.parse(await readBody(req, 64 * 1024));
  if (!counts || typeof counts !== 'object') throw badRequest('Send the stock counts to save.');
  const inventory = {};
  const db = readDb();
  for (const t of BINDER_TYPES) {
    inventory[t.id] = {};
    for (const c of t.colors) {
      const n = counts[t.id] && counts[t.id][c] !== undefined ? Number(counts[t.id][c]) : 0;
      if (!(Number.isInteger(n) && n >= 0 && n <= 99999)) throw badRequest(`${t.name} ${colorName(c)}: stock must be a whole number from 0 to 99999.`);
      inventory[t.id][c] = n;
      crossOut(db, t.id, c, n === 0);
    }
  }
  writeInventory(inventory);
  writeDb(db);
  sendJson(res, 200, { inventory: readInventory(), unavailable: db.settings.unavailable });
}

function writeInventory(inventory) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(INVENTORY_FILE + '.tmp', JSON.stringify(inventory, null, 2));
  fs.renameSync(INVENTORY_FILE + '.tmp', INVENTORY_FILE);
}

// Crosses a colour out in Colour availability (off = true), or makes it available again.
function crossOut(db, typeId, color, off) {
  const list = (db.settings.unavailable[typeId] || []).filter((c) => c !== color);
  if (off) list.push(color);
  db.settings.unavailable = cleanStock({ ...db.settings.unavailable, [typeId]: list });
}

// Statuses after the admin has confirmed payment. Moving an order into one of these takes its
// binders out of the stock counts; moving it back out (e.g. to cancelled) puts them back.
const PAID_STATUSES = ['paid', 'in_production', 'shipped', 'completed'];

// Changes the stock counts by the binders in an order's lines (sign -1 takes them, +1 returns
// them). Only colours with a count are changed. Designs on hand don't use a blank binder, and
// pre-ordered binders were for colours with none in stock, so neither changes the counts. A count that
// reaches 0 crosses the colour out; above 0 makes it available again. Returns notes such as
// "9-slots Yellow: 4 left" for the admin.
function adjustStock(lines, sign) {
  const inventory = readInventory();
  const db = readDb();
  const used = new Map(); // "typeId|colour" -> binders
  for (const l of lines || []) {
    const type = BINDER_TYPES.find((t) => t.name === l.binder_type);
    const design = l.design_id && db.designs.find((d) => d.id === l.design_id);
    if (!type || (design && isOnHand(design))) continue;
    // Lines list the binders that come from stock (a duo has two); older lines are one binder.
    const fromStock = Array.isArray(l.from_stock) ? l.from_stock : l.preorder ? [] : [l.color];
    for (const color of fromStock) {
      if (!Number.isInteger((inventory[type.id] || {})[color])) continue; // not tracked
      const key = `${type.id}|${color}`;
      used.set(key, (used.get(key) || 0) + (Number(l.qty) || 0));
    }
  }
  const notes = [];
  for (const [key, qty] of used) {
    const [typeId, color] = key.split('|');
    const counts = inventory[typeId];
    counts[color] = Math.min(99999, Math.max(0, counts[color] + sign * qty));
    crossOut(db, typeId, color, counts[color] === 0);
    notes.push(`${BINDER_TYPES.find((t) => t.id === typeId).name} ${colorName(color)}: ${counts[color]} left`);
  }
  if (notes.length) {
    writeInventory(inventory);
    writeDb(db);
  }
  return notes;
}

// Subclass for binders already engraved and in stock; their image is a photo of the real binder.
// Every page has it, so it can't be removed.
const ON_HAND = 'Designs on hand';
const isOnHand = (design) => (design.subclasses || []).some((s) => normTag(s) === normTag(ON_HAND));
// A pair of binders sold together (designs on hand are always a single binder).
const isDuo = (design) => !!(design.duo && design.duo.art) && !isOnHand(design);
// Subclass every duo set is tagged with (and only duo sets), so customers can filter to pairs.
const DUO = 'Duo';
// Every page has these two built-in subclasses.
const withBuiltIns = (list) => [ON_HAND, DUO].reduce((l, b) => (l.some((s) => normTag(s) === normTag(b)) ? l : [...l, b]), list);

// Tags a design with Duo if it's a duo set, and untags it otherwise.
function tagDuo(design) {
  const rest = (design.subclasses || []).filter((s) => normTag(s) !== normTag(DUO));
  design.subclasses = isDuo(design) ? [...rest, DUO] : rest;
}

// Most subclasses one page can have.
const MAX_SUBCLASSES = 200;

// A list (or comma-separated string) of short labels, trimmed, without duplicates. Callers check
// the length themselves, so nothing is dropped without saying so.
function cleanNames(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  const seen = new Set();
  const tags = [];
  for (const raw of list) {
    const tag = String(raw).replace(/\s+/g, ' ').trim().slice(0, 40);
    if (tag && !seen.has(normTag(tag))) {
      seen.add(normTag(tag));
      tags.push(tag);
    }
  }
  return tags;
}

async function createDesign(req, res) {
  const body = JSON.parse(await readBody(req));
  const db = readDb();
  const { error, fields, color2 } = validateFields(body, db);
  if (error) return sendJson(res, 400, { error });

  const id = `${slug(fields.name)}-${crypto.randomBytes(3).toString('hex')}`;
  const design = {
    id,
    ...fields,
    art: saveDataUrl(body.art, `${id}-art`),
    thumb: saveDataUrl(body.thumb, `${id}-thumb`),
    createdAt: new Date().toISOString(),
  };
  if (body.back) design.back = saveDataUrl(body.back, `${id}-back`);
  if (body.art2) design.duo = { art: saveDataUrl(body.art2, `${id}-art2`), color: color2 || fields.color };
  tagDuo(design);
  db.designs.unshift(design);
  writeDb(db);
  sendJson(res, 201, design);
}

// Updates a design's details. A new thumbnail is optional (sent when the type or colour changed).
// `back` is a new back-cover photo; `removeBack: true` deletes the current one.
async function updateDesign(id, req, res) {
  const body = JSON.parse(await readBody(req));
  const db = readDb();
  const design = db.designs.find((d) => d.id === id);
  if (!design) return sendJson(res, 404, { error: 'Design not found' });
  const { error, fields, color2 } = validateFields(body, db);
  if (error) return sendJson(res, 400, { error });
  if (design.duo) {
    // A new size can drop the old right-hand colour; it then follows the left one.
    const type = BINDER_TYPES.find((t) => t.id === fields.type);
    design.duo.color = color2 || (type.colors.includes(design.duo.color) ? design.duo.color : fields.color);
  }

  if (body.thumb) {
    const thumb = saveDataUrl(body.thumb, `${id}-thumb`);
    if (thumb !== design.thumb) {
      const old = path.join(DESIGNS_DIR, path.basename(design.thumb));
      if (path.dirname(old) === DESIGNS_DIR) fs.rmSync(old, { force: true });
    }
    design.thumb = thumb;
  }
  if (body.back || body.removeBack) {
    if (design.back) removeDesignFile(design.back);
    delete design.back;
    if (body.back) design.back = saveDataUrl(body.back, `${id}-back`);
  }
  Object.assign(design, fields, { updatedAt: new Date().toISOString() });
  tagDuo(design);
  delete design.genre;
  delete design.unavailable;
  delete design.tags;
  writeDb(db);
  sendJson(res, 200, design);
}

// PUT /api/designs/<id>/thumb { thumb } (admin): replaces only the shop picture, e.g. after a
// binder colour's shade changed. Nothing else about the design changes.
async function updateThumb(id, req, res) {
  const body = JSON.parse(await readBody(req));
  const db = readDb();
  const design = db.designs.find((d) => d.id === id);
  if (!design) return sendJson(res, 404, { error: 'Design not found' });
  const thumb = saveDataUrl(body.thumb, `${id}-thumb`);
  if (thumb !== design.thumb) removeDesignFile(design.thumb);
  design.thumb = thumb;
  design.updatedAt = new Date().toISOString();
  writeDb(db);
  sendJson(res, 200, design);
}

async function createCollection(req, res) {
  const body = JSON.parse(await readBody(req));
  const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!name) return sendJson(res, 400, { error: 'Page name is required' });
  const db = readDb();
  if (db.collections.some((c) => normTag(c.name) === normTag(name))) {
    return sendJson(res, 400, { error: `There is already a "${name}" page` });
  }
  const base = slug(normTag(name));
  let id = base;
  for (let n = 2; db.collections.some((c) => c.id === id); n++) id = `${base}-${n}`;
  const collection = { id, name, subclasses: withBuiltIns([]) };
  db.collections.push(collection);
  writeDb(db);
  sendJson(res, 201, collection);
}

// Replaces a page's subclass list (the admin adds/removes them one at a time). Designs keep only
// the subclasses that still exist on their page.
async function updateCollection(id, req, res) {
  const body = JSON.parse(await readBody(req));
  const db = readDb();
  const page = db.collections.find((c) => c.id === id);
  if (!page) return sendJson(res, 404, { error: 'Page not found' });
  if (body.subclasses !== undefined) {
    const subclasses = withBuiltIns(cleanNames(body.subclasses));
    if (subclasses.length > MAX_SUBCLASSES) return sendJson(res, 400, { error: `A page can have at most ${MAX_SUBCLASSES} subclasses` });
    page.subclasses = subclasses;
    const keep = new Set(page.subclasses.map(normTag));
    for (const d of db.designs) {
      if (d.page === id) d.subclasses = (d.subclasses || []).filter((x) => keep.has(normTag(x)));
    }
  }
  writeDb(db);
  sendJson(res, 200, page);
}

// POST /api/collections/<id>/price { subclass, price } (admin): sets the price of every design on a
// page that's tagged with the subclass, or of every design on the page when subclass is empty.
async function setCollectionPrice(id, req, res) {
  const body = JSON.parse(await readBody(req, 4 * 1024));
  const db = readDb();
  const page = db.collections.find((c) => c.id === id);
  if (!page) return sendJson(res, 404, { error: 'Page not found' });
  const price = Math.round(Number(body.price) * 100) / 100;
  if (!(price > 0 && price < 10000)) return sendJson(res, 400, { error: 'Price must be between 0 and 10000' });
  const sub = body.subclass ? normTag(body.subclass) : null;
  if (sub && !page.subclasses.some((s) => normTag(s) === sub)) return sendJson(res, 400, { error: "That page doesn't have that subclass" });
  const now = new Date().toISOString();
  let updated = 0;
  for (const d of db.designs) {
    if (d.page !== id || (sub && !(d.subclasses || []).some((x) => normTag(x) === sub))) continue;
    d.price = price;
    d.updatedAt = now;
    updated++;
  }
  writeDb(db);
  sendJson(res, 200, { updated, price });
}

// PATCH /api/featured { featured: [design ids] } (admin): the designs shown first in the shop, in order.
async function updateFeatured(req, res) {
  const body = JSON.parse(await readBody(req, 64 * 1024));
  if (!Array.isArray(body.featured)) return sendJson(res, 400, { error: 'featured must be a list of design ids' });
  const db = readDb();
  const ids = new Set(db.designs.map((d) => d.id));
  db.settings.featured = [...new Set(body.featured.map(String))].filter((x) => ids.has(x));
  writeDb(db);
  sendJson(res, 200, { featured: db.settings.featured });
}

// Removes a page only; its designs stay saved but are hidden from the shop until moved to another page.
function deleteCollection(id, res) {
  const db = readDb();
  if (!db.collections.some((c) => c.id === id)) return sendJson(res, 404, { error: 'Page not found' });
  db.collections = db.collections.filter((c) => c.id !== id);
  writeDb(db);
  sendJson(res, 200, { ok: true });
}

// POST /api/designs/<id>/relist (admin): puts a sold design on hand back on sale.
function relistDesign(id, res) {
  const db = readDb();
  const design = db.designs.find((d) => d.id === id);
  if (!design) return sendJson(res, 404, { error: 'Design not found' });
  delete design.soldOrderId;
  writeDb(db);
  sendJson(res, 200, design);
}

function deleteDesign(id, res) {
  const db = readDb();
  const design = db.designs.find((d) => d.id === id);
  if (!design) return sendJson(res, 404, { error: 'Design not found' });
  for (const rel of [design.art, design.thumb, design.back, design.duo && design.duo.art]) if (rel) removeDesignFile(rel);
  db.designs = db.designs.filter((d) => d.id !== id);
  db.settings.featured = db.settings.featured.filter((x) => x !== id);
  writeDb(db);
  sendJson(res, 200, { ok: true });
}

function readMessages() {
  try {
    return JSON.parse(fs.readFileSync(MESSAGES_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeMessages(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(MESSAGES_FILE + '.tmp', JSON.stringify(list, null, 2));
  fs.renameSync(MESSAGES_FILE + '.tmp', MESSAGES_FILE);
}

// Saves a message from the contact page. Anyone can send one; only the admin can read them.
async function createMessage(req, res) {
  const body = JSON.parse(await readBody(req, 64 * 1024));
  const text = (v, max) => String(v ?? '').trim().slice(0, max);
  const name = text(body.name, 80);
  const telegram = text(body.telegram, 40).replace(/^@/, '');
  const phone = text(body.phone, 30);
  const description = text(body.description, 5000);
  if (!name) return sendJson(res, 400, { error: 'Please enter your name' });
  if (!/^[A-Za-z0-9_]{5,32}$/.test(telegram)) return sendJson(res, 400, { error: 'Please enter a valid Telegram handle (5-32 letters, numbers or underscores)' });
  if (phone && !/^[0-9+()\-\s]{6,30}$/.test(phone)) return sendJson(res, 400, { error: 'Please enter a valid phone number' });
  if (!description) return sendJson(res, 400, { error: 'Please describe the art you would like' });
  const list = readMessages();
  if (list.length >= 5000) return sendJson(res, 503, { error: "We can't take new messages right now. Please try again later." });
  list.unshift({ id: crypto.randomUUID(), name, telegram, phone, description, createdAt: new Date().toISOString() });
  writeMessages(list);
  sendJson(res, 201, { ok: true });
}

function deleteMessage(id, res) {
  const list = readMessages();
  if (!list.some((m) => m.id === id)) return sendJson(res, 404, { error: 'Message not found' });
  writeMessages(list.filter((m) => m.id !== id));
  sendJson(res, 200, { ok: true });
}

// ─── Orders (Supabase, admin only) ─────────────────────────────────────────────────────
const ORDER_STATUSES = ['pending', 'payment_submitted', 'paid', 'in_production', 'shipped', 'completed', 'cancelled'];

// Calls Supabase with the secret key. Throws with Supabase's message on failure.
async function supa(pathAndQuery, options = {}) {
  if (!SUPABASE_URL || !SUPABASE_SECRET) {
    throw Object.assign(new Error('The Orders page isn\'t set up yet: add SUPABASE_SERVICE_ROLE_KEY to the .env file and restart the server.'), { status: 503 });
  }
  const headers = { apikey: SUPABASE_SECRET, 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (SUPABASE_SECRET.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_SECRET}`; // legacy JWT keys
  const res = await fetch(`${SUPABASE_URL}${pathAndQuery}`, { ...options, headers });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw Object.assign(new Error((body && (body.message || body.error)) || `Supabase error ${res.status}`), { status: 502 });
  return body;
}

// Short order number customers see, e.g. #3F9A1C2B (same as the website's).
const orderNumber = (id) => String(id).slice(0, 8).toUpperCase();
const fileSlug = (s) => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';

// Readable name for a custom design's artwork, e.g. 3F9A1C2B_Ash-Ketchum_9-pocket_Grey_1.png
function artFileName(order, line, index) {
  const ext = (/\.([a-z0-9]+)$/i.exec(line.art_path || '') || [, 'jpg'])[1];
  return `${orderNumber(order.id)}_${fileSlug(order.customer_name || 'customer')}_${fileSlug(line.binder_type)}_${fileSlug(line.color_name)}_${index + 1}.${ext}`;
}

async function listOrders(res) {
  const orders = await supa('/rest/v1/orders?select=*&order=created_at.desc');
  const ids = [...new Set(orders.map((o) => o.user_id))];
  const profiles = ids.length ? await supa(`/rest/v1/profiles?select=id,email&id=in.(${ids.join(',')})`) : [];
  const emails = new Map(profiles.map((p) => [p.id, p.email]));
  const notes = readNotes();
  sendJson(res, 200, orders.map((o) => ({ ...o, account_email: emails.get(o.user_id) || null, admin_note: notes[o.id] || '' })));
}

// The admin's private notes on orders: { orderId: text }. Kept on this server, not in Supabase,
// because customers can read their own order rows there.
function readNotes() {
  try {
    return JSON.parse(fs.readFileSync(NOTES_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeNote(id, text) {
  const notes = readNotes();
  if (text) notes[id] = text;
  else delete notes[id];
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(NOTES_FILE + '.tmp', JSON.stringify(notes, null, 2));
  fs.renameSync(NOTES_FILE + '.tmp', NOTES_FILE);
}

// PUT /api/orders/<id>/note { note } (admin): saves the private note (empty removes it).
async function saveOrderNote(id, req, res) {
  const { note } = JSON.parse(await readBody(req, 16 * 1024));
  const text = String(note ?? '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  const [order] = await supa(`/rest/v1/orders?select=id&id=eq.${id}`);
  if (!order) return sendJson(res, 404, { error: 'Order not found' });
  writeNote(id, text);
  sendJson(res, 200, { note: text });
}

// POST /api/orders/<id>/proof { image: data URL } (admin): adds or replaces the payment screenshot,
// e.g. one the customer sent privately. A pending order moves to "payment submitted"; the old
// screenshot, if any, is deleted.
async function uploadProof(id, req, res) {
  const { image } = JSON.parse(await readBody(req));
  const m = /^data:image\/(png|jpeg|webp|heic|heif);base64,([A-Za-z0-9+/=]+)$/.exec(String(image || ''));
  if (!m) return sendJson(res, 400, { error: 'Please choose a PNG, JPG, WebP or HEIC picture.' });
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.length > 10 * 1024 * 1024) return sendJson(res, 400, { error: 'That picture is over 10 MB. Please choose a smaller one.' });
  const [order] = await supa(`/rest/v1/orders?select=id,user_id,status,payment_proof_path&id=eq.${id}`);
  if (!order) return sendJson(res, 404, { error: 'Order not found' });

  // Saved in the customer's folder, like the screenshots they upload themselves.
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1];
  const filePath = `${order.user_id}/admin-${id}-${Date.now()}.${ext}`;
  const headers = { apikey: SUPABASE_SECRET, 'Content-Type': `image/${m[1]}` };
  if (SUPABASE_SECRET.startsWith('eyJ')) headers.Authorization = `Bearer ${SUPABASE_SECRET}`; // legacy JWT keys
  const up = await fetch(`${SUPABASE_URL}/storage/v1/object/payment-proofs/${filePath.split('/').map(encodeURIComponent).join('/')}`, { method: 'POST', headers, body: bytes });
  if (!up.ok) {
    const body = await up.json().catch(() => ({}));
    return sendJson(res, 502, { error: `Couldn't upload the picture: ${body.message || body.error || up.status}` });
  }

  const changes = { payment_proof_path: filePath, payment_submitted_at: new Date().toISOString() };
  if (order.status === 'pending') changes.status = 'payment_submitted';
  const [updated] = await supa(`/rest/v1/orders?id=eq.${id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(changes),
  });
  if (order.payment_proof_path) {
    try {
      await supa('/storage/v1/object/payment-proofs', { method: 'DELETE', body: JSON.stringify({ prefixes: [order.payment_proof_path] }) });
    } catch {
      // A leftover old screenshot only takes up storage.
    }
  }
  sendJson(res, 200, updated);
}

async function updateOrderStatus(id, req, res) {
  const { status } = JSON.parse(await readBody(req, 4096));
  if (!ORDER_STATUSES.includes(status)) return sendJson(res, 400, { error: 'Unknown status' });
  const [before] = await supa(`/rest/v1/orders?select=status&id=eq.${id}`);
  if (!before) return sendJson(res, 404, { error: 'Order not found' });
  const rows = await supa(`/rest/v1/orders?id=eq.${id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ status }),
  });
  if (!rows.length) return sendJson(res, 404, { error: 'Order not found' });
  if (status === 'cancelled') releaseOnHand(id); // its designs on hand go back on sale
  const wasPaid = PAID_STATUSES.includes(before.status);
  const nowPaid = PAID_STATUSES.includes(status);
  const stock = wasPaid === nowPaid ? [] : adjustStock(rows[0].items, nowPaid ? -1 : 1);
  sendJson(res, 200, { ...rows[0], stock, stockReturned: wasPaid && !nowPaid });
}

// DELETE /api/orders/<id> (admin): permanently removes a cancelled order, with its customers'
// uploaded artwork and payment screenshot. Orders that aren't cancelled can't be deleted.
async function deleteOrder(id, res) {
  const [order] = await supa(`/rest/v1/orders?select=status,items,payment_proof_path&id=eq.${id}`);
  if (!order) return sendJson(res, 404, { error: 'Order not found' });
  if (order.status !== 'cancelled') return sendJson(res, 409, { error: 'Only cancelled orders can be deleted. Set it to Cancelled first.' });
  const files = [
    ['custom-art', (order.items || []).map((l) => l.art_path).filter(Boolean)],
    ['payment-proofs', [order.payment_proof_path].filter(Boolean)],
  ];
  for (const [bucket, prefixes] of files) {
    if (!prefixes.length) continue;
    try {
      await supa(`/storage/v1/object/${bucket}`, { method: 'DELETE', body: JSON.stringify({ prefixes }) });
    } catch {
      // The order is still deleted; a leftover file only takes up storage.
    }
  }
  await supa(`/rest/v1/orders?id=eq.${id}`, { method: 'DELETE' });
  writeNote(id, '');
  sendJson(res, 200, { ok: true });
}

// A short-lived download link for one custom design's artwork, saved under a readable name.
async function artDownload(id, index, res) {
  const [order] = await supa(`/rest/v1/orders?select=*&id=eq.${id}`);
  const line = order && order.items[index];
  if (!line || !line.art_path) return sendJson(res, 404, { error: 'No artwork for that item' });
  const signed = await supa(`/storage/v1/object/sign/custom-art/${line.art_path.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    body: JSON.stringify({ expiresIn: 300 }),
  });
  const url = `${SUPABASE_URL}/storage/v1${signed.signedURL}&download=${encodeURIComponent(artFileName(order, line, index))}`;
  sendJson(res, 200, { url });
}

// ─── Checkout (customers) ──────────────────────────────────────────────────────────────
// The cart page sends only what's in the cart and the delivery details. Every price is worked out
// here from the catalogue (designs.json + catalog.js), with the same rules the shop pages show.
const MAX_QTY = 20;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

// Shown when this computer's .env has no Supabase secret key (e.g. a fresh clone of the repo).
const SETUP_ERROR = "Checkout isn't set up on this computer yet: add SUPABASE_SERVICE_ROLE_KEY to the .env file (copy .env.example) and restart the server.";

// The logged-in customer, from the Supabase access token the page sends. Null if not logged in.
// Throws a 503 if the server has no Supabase key, so that isn't mistaken for being logged out.
async function customerFrom(req) {
  if (!SUPABASE_URL || !SUPABASE_SECRET) throw Object.assign(new Error(SETUP_ERROR), { status: 503 });
  const m = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SUPABASE_SECRET, Authorization: `Bearer ${m[1]}` } });
  if (!res.ok) return null;
  const user = await res.json();
  return user && user.id ? user : null;
}

// Texture of a colour on a binder type (velvet for velvet colours), or null for single-texture types.
function finishOf(type, color) {
  if (!type.finishes) return null;
  return type.finishes.find((f) => f.colors.includes(color)) || type.finishes[0];
}
const colorName = (value) => BINDER_COLORS.find((c) => c.id === value).name;
const cents = (n) => Math.round(n * 100);

// One cart line → an order line with its price. Throws a 400 for anything that isn't for sale.
function priceLine(item, user, db) {
  const qty = Number(item && item.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw badRequest(`Quantities must be from 1 to ${MAX_QTY}.`);
  const color = String(item.color || '');

  // Custom design: the binder's base price plus any texture surcharge; never discounted.
  if (item.custom === true) {
    const type = BINDER_TYPES.find((t) => t.id === item.type);
    if (!type) throw badRequest('A custom design in your cart uses a binder type we no longer sell. Please remove it.');
    if (!type.colors.includes(color)) throw badRequest('A custom design in your cart has an unknown colour.');
    const artPath = String(item.art_path || '');
    if (!artPath.startsWith(`${user.id}/`) || artPath.includes('..')) throw badRequest('The artwork for a custom design is missing. Please remove it and add it again.');
    const finish = finishOf(type, color);
    const price = type.basePrice + ((finish && finish.extraPrice) || 0);
    return {
      name: 'Custom design', binder_type: type.name, color, color_name: colorName(color),
      unit_price: price, original_price: price, discount_percent: 0, qty,
      custom: true, texture: finish ? finish.name : 'PU Leather', art_path: artPath,
      ...(outOfStock(db, type, color) ? { preorder: true } : {}),
    };
  }

  // Shop design: the admin's price plus any texture surcharge, less the storewide discount while
  // it's on, otherwise the design's own discount (they never stack).
  const design = db.designs.find((d) => d.id === item.id);
  if (!design) throw badRequest('Something in your cart is no longer sold. Please refresh the cart page.');
  const type = BINDER_TYPES.find((t) => t.id === design.type) || BINDER_TYPES.find((t) => t.id === '9-pocket');
  if (!type.colors.includes(color)) throw badRequest(`"${design.name}" isn't available in that colour.`);
  // Designs on hand are binders already made: sold only in their own colour, whatever the colour stock.
  const onHand = isOnHand(design);
  if (onHand && design.soldOrderId) throw badRequest(`Sorry, "${design.name}" has just been sold. Please remove it from your cart.`);
  if (onHand && qty !== 1) throw badRequest(`"${design.name}" is one of a kind, so you can only order one.`);
  if (onHand && color !== design.color) throw badRequest(`"${design.name}" is a binder on hand and only comes in ${colorName(design.color)}. Please remove it and add it again.`);
  // A duo is two binders: the second colour is the right-hand binder's.
  const duo = isDuo(design);
  const color2 = duo ? String(item.color2 || '') : null;
  if (duo && !type.colors.includes(color2)) throw badRequest(`Please choose a colour for both binders of "${design.name}".`);
  const colors = duo ? [color, color2] : [color];
  const extra = (c) => { const f = finishOf(type, c); return (f && f.extraPrice) || 0; };
  const original = design.price + colors.reduce((sum, c) => sum + extra(c), 0);
  const discount = db.settings.storeDiscount > 0 ? db.settings.storeDiscount : design.discount || 0;
  const price = discount ? Math.round(original * (100 - discount)) / 100 : original;
  // Colours that are out of stock are made as a pre-order (designs on hand are already made).
  // from_stock lists the binders the stock counts give up when the order is paid.
  const out = colors.filter((c) => !onHand && outOfStock(db, type, c));
  return {
    design_id: design.id, name: duo ? `${design.name} (duo set)` : design.name, binder_type: type.name,
    color, color_name: colors.map(colorName).join(' + '), unit_price: price, original_price: original, discount_percent: discount, qty,
    ...(duo ? { duo: true, color2 } : {}),
    ...(out.length ? { preorder: true } : {}),
    from_stock: onHand ? [] : colors.filter((c) => !out.includes(c)),
  };
}

// Delivery details, checked with the same rules as the cart page. Orders being collected need no
// address, and are saved without one.
function checkDetails(d, collect) {
  const s = (v, max) => String(v ?? '').trim().slice(0, max);
  const out = {
    contact_method: s(d.contactMethod, 10), contact: s(d.contact, 100), customer_name: s(d.name, 80),
    phone: s(d.phone, 20), address: s(d.address, 200), unit_number: s(d.unit, 20) || null, postal_code: s(d.postal, 6),
  };
  if (out.contact_method === 'telegram') {
    if (!/^@?[A-Za-z0-9_]{5,32}$/.test(out.contact)) throw badRequest('Please enter your Telegram username, e.g. @tcgengrave.');
    out.contact = out.contact.replace(/^@/, '');
  } else if (out.contact_method === 'gmail') {
    if (!/^[^\s@]+@gmail\.com$/i.test(out.contact)) throw badRequest('Please enter a Gmail address, e.g. name@gmail.com.');
    out.contact = out.contact.toLowerCase();
  } else throw badRequest('Please choose how we should contact you.');
  if (!out.customer_name) throw badRequest('Please enter your name.');
  if (!/^(\+?65[\s-]?)?[3689]\d{3}[\s-]?\d{4}$/.test(out.phone)) throw badRequest('Please enter a Singapore phone number, e.g. 9123 4567.');
  if (collect) return { ...out, address: null, unit_number: null, postal_code: null };
  if (!out.address) throw badRequest('Please enter your address.');
  if (!/^\d{6}$/.test(out.postal_code)) throw badRequest('Please enter a 6-digit postal code.');
  return out;
}

// POST /api/checkout { orderId, items, details, shipping } → { orderId, total }
// shipping is 'mail', 'courier' or 'collect'; the fee comes from catalog.js, and courier-only binders
// can't be mailed.
async function checkout(req, res) {
  const user = await customerFrom(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in again to check out.' });
  const body = JSON.parse(await readBody(req, 256 * 1024));
  const orderId = String(body.orderId || '');
  if (!UUID_RE.test(orderId)) return sendJson(res, 400, { error: 'Bad order id' });
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) return sendJson(res, 400, { error: 'Your cart is empty.' });

  const db = readDb();
  const items = body.items.map((i) => priceLine(i, user, db));
  const typeIds = items.map((l) => BINDER_TYPES.find((t) => t.name === l.binder_type).id);
  const shipping = shippingOptions(typeIds).find((s) => s.id === body.shipping);
  if (!shipping) {
    throw badRequest(body.shipping === 'mail'
      ? "Toploader 9-slots and 12-slots binders can't go by tracked mailing. Please choose Courier or self collection."
      : 'Please choose a mailing option.');
  }
  const details = checkDetails(body.details || {}, !!shipping.collect);
  const subtotal = cents(items.reduce((sum, l) => sum + l.unit_price * l.qty, 0)) / 100;
  const total = cents(subtotal + shipping.price) / 100;

  const [existing] = await supa(`/rest/v1/orders?select=id&id=eq.${orderId}`);
  if (existing) return sendJson(res, 409, { error: 'This order has already been placed. Please refresh the cart page.' });
  const onHandIds = reserveOnHand(items, orderId);
  try {
    await supa('/rest/v1/orders', {
      method: 'POST',
      body: JSON.stringify({
        id: orderId, user_id: user.id, status: 'pending',
        items, item_count: items.reduce((n, l) => n + l.qty, 0), subtotal, shipping_fee: shipping.price, total,
        ...details,
      }),
    });
  } catch (err) {
    releaseOnHand(orderId, onHandIds);
    throw err;
  }
  sendJson(res, 200, { orderId, total });
}

// Marks the order's designs on hand as sold, so the shop hides them and nobody else can buy them.
// Reads and writes the file with nothing in between, so two checkouts can't both get the same one.
// Returns the ids marked.
function reserveOnHand(items, orderId) {
  const db = readDb();
  const designs = items.map((l) => db.designs.find((d) => d.id === l.design_id)).filter((d) => d && isOnHand(d));
  const taken = designs.find((d) => d.soldOrderId);
  if (taken) throw badRequest(`Sorry, "${taken.name}" has just been sold. Please remove it from your cart.`);
  if (!designs.length) return [];
  for (const d of designs) d.soldOrderId = orderId;
  writeDb(db);
  return designs.map((d) => d.id);
}

// Puts an order's designs on hand back on sale (all of them, or only `ids`).
function releaseOnHand(orderId, ids = null) {
  const db = readDb();
  const designs = db.designs.filter((d) => d.soldOrderId === orderId && (!ids || ids.includes(d.id)));
  for (const d of designs) delete d.soldOrderId;
  if (designs.length) writeDb(db);
}

// ─── PayNow payment proof ──────────────────────────────────────────────────────────────
// After checkout the customer pays by scanning the shop's static PayNow QR code, then uploads a
// screenshot to the private "payment-proofs" bucket (in a folder named after them). The order moves
// to 'payment_submitted' until the admin checks the proof and marks it paid.

// A short-lived link to a private storage file. Throws if the file doesn't exist.
async function signedUrl(bucket, filePath, downloadName) {
  const signed = await supa(`/storage/v1/object/sign/${bucket}/${filePath.split('/').map(encodeURIComponent).join('/')}`, {
    method: 'POST',
    body: JSON.stringify({ expiresIn: 300 }),
  });
  return `${SUPABASE_URL}/storage/v1${signed.signedURL}${downloadName ? `&download=${encodeURIComponent(downloadName)}` : ''}`;
}

// GET /api/checkout/<id>: the customer's own order, for the payment page.
async function customerOrder(orderId, req, res) {
  const user = await customerFrom(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in to see this order.' });
  const [order] = await supa(`/rest/v1/orders?select=id,user_id,status,total,currency,payment_proof_path&id=eq.${orderId}`);
  if (!order || order.user_id !== user.id) return sendJson(res, 404, { error: 'Order not found.' });
  sendJson(res, 200, { orderId, status: order.status, total: Number(order.total), currency: order.currency, proofSubmitted: !!order.payment_proof_path });
}

// POST /api/checkout/<id>/proof { path }: records the uploaded screenshot on the customer's order.
async function submitProof(orderId, req, res) {
  const user = await customerFrom(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in again to submit your payment.' });
  const { path: proofPath } = JSON.parse(await readBody(req, 4096));
  const p = String(proofPath || '');
  if (!p.startsWith(`${user.id}/`) || p.includes('..')) return sendJson(res, 400, { error: 'Please upload your payment screenshot again.' });
  const [order] = await supa(`/rest/v1/orders?select=id,user_id,status&id=eq.${orderId}`);
  if (!order || order.user_id !== user.id) return sendJson(res, 404, { error: 'Order not found.' });
  if (!['pending', 'payment_submitted'].includes(order.status)) return sendJson(res, 409, { error: 'This order has already been paid.' });
  try {
    await signedUrl('payment-proofs', p); // makes sure the file really was uploaded
  } catch {
    return sendJson(res, 400, { error: "We couldn't find your screenshot. Please upload it again." });
  }
  await supa(`/rest/v1/orders?id=eq.${orderId}`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'payment_submitted', payment_proof_path: p, payment_submitted_at: new Date().toISOString() }),
  });
  sendJson(res, 200, { orderId, status: 'payment_submitted' });
}

// GET /api/orders/<id>/proof (admin): a link to view the customer's payment screenshot.
async function proofLink(id, res) {
  const [order] = await supa(`/rest/v1/orders?select=id,payment_proof_path&id=eq.${id}`);
  if (!order || !order.payment_proof_path) return sendJson(res, 404, { error: 'No payment proof for this order' });
  sendJson(res, 200, { url: await signedUrl('payment-proofs', order.payment_proof_path) });
}

function serveStatic(req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (rel.endsWith('/')) rel += 'index.html';
  // /designs/... comes from the designs folder; everything else from public/.
  const fromDesigns = rel.startsWith('/designs/');
  const base = fromDesigns ? DESIGNS_DIR : PUBLIC_DIR;
  const file = path.join(base, fromDesigns ? rel.slice('/designs'.length) : rel);
  const inside = file.startsWith(base + path.sep);
  const hidden = rel.split('/').some((seg) => seg.startsWith('.'));
  if (!inside || hidden) {
    res.writeHead(404).end('Not found');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
}

// First start with a persistent disk: copy the designs from the repo onto it once. After that the
// disk is the source of truth (designs uploaded on the live site are saved there, not in git).
if (STORAGE_DIR && !fs.existsSync(DB_FILE) && fs.existsSync(path.join(REPO_DESIGNS_DIR, 'designs.json'))) {
  fs.cpSync(REPO_DESIGNS_DIR, DESIGNS_DIR, { recursive: true });
  console.log(`Copied the designs from the repo to ${DESIGNS_DIR}`);
}
fs.mkdirSync(DESIGNS_DIR, { recursive: true });
if (!fs.existsSync(DB_FILE)) writeDb({ designs: [], collections: DEFAULT_COLLECTIONS });
migrate();

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  // Basic security headers on every response.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  try {
    if (pathname === '/api/designs' && req.method === 'POST') {
      if (!(await requireAdmin(req, res))) return;
      return await createDesign(req, res);
    }
    if (pathname === '/api/me' && req.method === 'GET') {
      const user = await customerFrom(req);
      return sendJson(res, 200, { admin: !!(user && user.app_metadata && user.app_metadata.role === 'admin' && user.email_confirmed_at) });
    }
    if (pathname === '/api/checkout' && req.method === 'POST') return await checkout(req, res);
    const customerMatch = /^\/api\/checkout\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/proof)?$/.exec(pathname);
    if (customerMatch && !customerMatch[2] && req.method === 'GET') return await customerOrder(customerMatch[1], req, res);
    if (customerMatch && customerMatch[2] && req.method === 'POST') return await submitProof(customerMatch[1], req, res);
    if (pathname.startsWith('/api/orders') && !(await requireAdmin(req, res))) return;
    if (pathname === '/api/orders' && req.method === 'GET') return await listOrders(res);
    const uuid = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
    const orderMatch = new RegExp(`^/api/orders/${uuid}$`).exec(pathname);
    if (orderMatch && req.method === 'PATCH') return await updateOrderStatus(orderMatch[1], req, res);
    if (orderMatch && req.method === 'DELETE') return await deleteOrder(orderMatch[1], res);
    const artMatch = new RegExp(`^/api/orders/${uuid}/art/(\\d{1,3})$`).exec(pathname);
    if (artMatch && req.method === 'GET') return await artDownload(artMatch[1], Number(artMatch[2]), res);
    const proofMatch = new RegExp(`^/api/orders/${uuid}/proof$`).exec(pathname);
    if (proofMatch && req.method === 'GET') return await proofLink(proofMatch[1], res);
    if (proofMatch && req.method === 'POST') return await uploadProof(proofMatch[1], req, res);
    const noteMatch = new RegExp(`^/api/orders/${uuid}/note$`).exec(pathname);
    if (noteMatch && req.method === 'PUT') return await saveOrderNote(noteMatch[1], req, res);
    if (pathname === '/api/stock' && req.method === 'PATCH') {
      if (!(await requireAdmin(req, res))) return;
      return await updateStock(req, res);
    }
    if (pathname === '/api/inventory' && ['GET', 'PATCH', 'PUT'].includes(req.method)) {
      if (!(await requireAdmin(req, res))) return;
      if (req.method === 'GET') return sendJson(res, 200, readInventory());
      if (req.method === 'PUT') return await replaceInventory(req, res);
      return await updateInventory(req, res);
    }
    if (pathname === '/api/settings' && req.method === 'PATCH') {
      if (!(await requireAdmin(req, res))) return;
      return await updateSettings(req, res);
    }
    if (pathname === '/api/featured' && req.method === 'PATCH') {
      if (!(await requireAdmin(req, res))) return;
      return await updateFeatured(req, res);
    }
    if (pathname === '/api/messages' && req.method === 'POST') return await createMessage(req, res);
    if (pathname === '/api/messages' && req.method === 'GET') {
      if (!(await requireAdmin(req, res))) return;
      return sendJson(res, 200, readMessages());
    }
    const msg = /^\/api\/messages\/([a-f0-9-]+)$/.exec(pathname);
    if (msg && req.method === 'DELETE') {
      if (!(await requireAdmin(req, res))) return;
      return deleteMessage(msg[1], res);
    }
    if (pathname === '/api/collections' && req.method === 'POST') {
      if (!(await requireAdmin(req, res))) return;
      return await createCollection(req, res);
    }
    const page = /^\/api\/collections\/([a-z0-9-]+)$/.exec(pathname);
    if (page && req.method === 'DELETE') {
      if (!(await requireAdmin(req, res))) return;
      return deleteCollection(page[1], res);
    }
    if (page && req.method === 'PATCH') {
      if (!(await requireAdmin(req, res))) return;
      return await updateCollection(page[1], req, res);
    }
    const pagePrice = /^\/api\/collections\/([a-z0-9-]+)\/price$/.exec(pathname);
    if (pagePrice && req.method === 'POST') {
      if (!(await requireAdmin(req, res))) return;
      return await setCollectionPrice(pagePrice[1], req, res);
    }
    const one = /^\/api\/designs\/([a-z0-9-]+)$/.exec(pathname);
    if (one && req.method === 'DELETE') {
      if (!(await requireAdmin(req, res))) return;
      return deleteDesign(one[1], res);
    }
    const relist = /^\/api\/designs\/([a-z0-9-]+)\/relist$/.exec(pathname);
    if (relist && req.method === 'POST') {
      if (!(await requireAdmin(req, res))) return;
      return relistDesign(relist[1], res);
    }
    if (one && req.method === 'PATCH') {
      if (!(await requireAdmin(req, res))) return;
      return await updateDesign(one[1], req, res);
    }
    const thumbMatch = /^\/api\/designs\/([a-z0-9-]+)\/thumb$/.exec(pathname);
    if (thumbMatch && req.method === 'PUT') {
      if (!(await requireAdmin(req, res))) return;
      return await updateThumb(thumbMatch[1], req, res);
    }
    if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
    serveStatic(req, res, pathname);
  } catch (err) {
    sendJson(res, err.status || (err instanceof SyntaxError ? 400 : 500), { error: err.message });
  }
}).listen(PORT, () => {
  console.log(`Shop:   http://localhost:${PORT}/`);
  console.log(`Admin:  http://localhost:${PORT}/admin.html`);
  if (!SUPABASE_SECRET) {
    console.warn('\nWarning: no SUPABASE_SERVICE_ROLE_KEY in .env, so checkout and the admin Orders page won\'t work.');
    console.warn('Copy .env.example to .env, add the key, and restart the server.\n');
  }
});
