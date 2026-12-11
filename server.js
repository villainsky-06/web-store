require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const env = process.env;
const PORT = Number(env.PORT) || 3000;
const STORE_NAME = env.STORE_NAME || 'DAMSSTORE';
const DB_FILE = path.join(__dirname, 'data', 'db.json');
const AVATAR_MAX_CHARS = 400000; /* ±300 KB setelah base64 */

/* ================= DATABASE (file JSON sederhana) ================= */
function seedProducts() {
  return [
    { id: 'p1', name: 'Panel Bot WhatsApp', cat: 'Bot WA', price: 45000, inStock: true, icon: 'bot', img: null, type: 'file', links: [], desc: 'Panel bot WhatsApp siap pakai, instan dan otomatis.' },
    { id: 'p2', name: 'Script Premium Web', cat: 'Script', price: 120000, inStock: true, icon: 'code', img: null, type: 'file', links: [], desc: 'Script website premium lengkap dengan dokumentasi.' },
    { id: 'p3', name: 'Top Up Diamond 100', cat: 'Top Up Game', price: 20000, inStock: true, icon: 'gem', img: null, type: 'account', links: [], desc: 'Top up diamond game favoritmu, proses cepat.' },
    { id: 'p4', name: 'Akun Netflix Premium', cat: 'Akun Premium', price: 35000, inStock: false, icon: 'film', img: null, type: 'account', links: [], desc: 'Akun Netflix Premium 1 bulan dengan garansi aktif.' },
    { id: 'p5', name: 'Canva Pro 1 Bulan', cat: 'Akun Premium', price: 15000, inStock: true, icon: 'palette', img: null, type: 'account', links: [], desc: 'Akses penuh fitur Canva Pro selama 30 hari.' }
  ];
}

function loadDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { return null; }
}
const db = loadDb() || { users: {}, sessions: {}, products: seedProducts(), categories: [], topups: [], transactions: [] };

/* Migrasi data lama: customLink (satu link) menjadi links (daftar link), dan kategori dikumpulkan dari produk */
function migrateDb() {
  if (!Array.isArray(db.categories)) db.categories = [];
  for (const p of db.products) {
    if (!Array.isArray(p.links)) p.links = p.customLink ? [String(p.customLink)] : [];
    delete p.customLink;
    if (p.cat && !db.categories.includes(p.cat)) db.categories.push(p.cat);
    p.popular = !!p.popular;
    /* Stok berupa jumlah. Data lama (hanya Tersedia/Habis) dimigrasi: habis = 0, tersedia = jumlah link atau 10 */
    if (!Number.isInteger(p.stock) || p.stock < 0) p.stock = p.inStock ? (p.type === 'file' && p.links.length ? p.links.length : 10) : 0;
    p.unlimited = !!p.unlimited;
    if (!Array.isArray(p.variants)) p.variants = [];
    p.variants = p.variants.filter(v => v && v.id && v.label).map(v => ({
      id: String(v.id), label: String(v.label), price: Math.max(0, parseInt(v.price, 10) || 0),
      stock: Number.isInteger(v.stock) && v.stock >= 0 ? v.stock : 0, unlimited: !!v.unlimited
    }));
    /* Sewa: harga per hari / per bulan (bukan daftar paket tetap) */
    const rc = p.rentConfig && typeof p.rentConfig === 'object' ? p.rentConfig : {};
    let pricePerDay = Math.max(0, parseInt(rc.pricePerDay, 10) || 0);
    let pricePerMonth = Math.max(0, parseInt(rc.pricePerMonth, 10) || 0);
    /* Migrasi paket lama → ambil harga unit terkecil sebagai rate */
    if (!Array.isArray(p.rentPlans)) p.rentPlans = [];
    if ((!pricePerDay && !pricePerMonth) && p.rentPlans.length) {
      for (const r of p.rentPlans) {
        const d = Math.max(1, parseInt(r.duration, 10) || 1);
        const pr = Math.max(0, parseInt(r.price, 10) || 0);
        if (r.unit === 'month') {
          const unit = Math.floor(pr / d);
          if (unit > 0 && (!pricePerMonth || unit < pricePerMonth)) pricePerMonth = unit;
        } else {
          const unit = Math.floor(pr / d);
          if (unit > 0 && (!pricePerDay || unit < pricePerDay)) pricePerDay = unit;
        }
      }
    }
    p.rentConfig = {
      pricePerDay,
      pricePerMonth,
      minDays: Math.max(1, parseInt(rc.minDays, 10) || 1),
      maxDays: Math.max(1, parseInt(rc.maxDays, 10) || 365),
      minMonths: Math.max(1, parseInt(rc.minMonths, 10) || 1),
      maxMonths: Math.max(1, parseInt(rc.maxMonths, 10) || 24)
    };
    if (p.type === 'rent') {
      const rates = [pricePerDay, pricePerMonth].filter(n => n > 0);
      if (rates.length) p.price = Math.min(...rates);
      if (!p.unlimited && (!Number.isInteger(p.stock) || p.stock < 0)) p.stock = 10;
    }
    syncStock(p);
  }
  for (const u of Object.values(db.users)) {
    if (u.provider === 'google' && !u.googleEmail) u.googleEmail = u.email;
  }
}
migrateDb();

function saveDb() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

/* ================= PASSWORD ================= */
function hashPw(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function checkPw(pw, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, h] = stored.split(':');
  const t = crypto.scryptSync(String(pw), salt, 64);
  const b = Buffer.from(h, 'hex');
  return b.length === t.length && crypto.timingSafeEqual(b, t);
}

/* Akun admin dibuat dari .env. Jika password di .env berubah (dan admin belum mengganti password
   lewat Edit Profil), hash di database ikut disamakan supaya login admin selalu sesuai .env. */
(function seedAdmin() {
  const username = (env.ADMIN_USERNAME || 'admin').toLowerCase();
  const pw = env.ADMIN_PASSWORD || 'ganti-password-ini';
  let admin = Object.values(db.users).find(u => u.seedAdmin) || db.users[username];
  if (!admin) {
    admin = db.users[username] = { username, name: 'Admin ' + STORE_NAME, role: 'admin', provider: 'local', balance: 0 };
  }
  admin.seedAdmin = true;
  admin.role = 'admin';
  if (!admin.pwChanged && !checkPw(pw, admin.passwordHash)) admin.passwordHash = hashPw(pw);
  saveDb();
})();

/* ================= TELEGRAM ================= */
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const rp = n => 'Rp ' + Number(n || 0).toLocaleString('id-ID');

async function tgSend(chatId, text) {
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!token || !chatId) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true })
    });
    return r.ok;
  } catch (e) {
    console.error('[telegram]', e.message);
    return false;
  }
}
const notifyOwner = text => tgSend(env.TELEGRAM_OWNER_ID, text);
const notifyChannel = text => tgSend(env.TELEGRAM_CHANNEL_ID, text);

/* ================= MELDAPAY ================= */
/* Endpoint, nama field, dan header bisa disesuaikan lewat .env sesuai dokumentasi Meldapay. */
async function meldaCreatePayment({ amount, externalId, description }) {
  const key = env.MELDAPAY_API_KEY;
  if (!key) throw new Error('MELDAPAY_API_KEY belum diisi di .env');
  const base = (env.MELDAPAY_BASE_URL || 'https://meldapay.com/api').replace(/\/$/, '');
  const route = env.MELDAPAY_CREATE_PATH || '/payments';
  const r = await fetch(base + route, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`
    },
    body: JSON.stringify({
      amount,
      external_id: externalId,
      description,
      callback_url: `${env.PUBLIC_URL}/api/webhook/meldapay`,
      return_url: `${env.PUBLIC_URL}/?topup=${externalId}`
    })
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || data.error || `Meldapay error ${r.status}`);
  const d = data.data || data;
  return {
    paymentUrl: d.payment_url || d.checkout_url || d.url,
    providerId: d.id || d.payment_id || null
  };
}

function verifyWebhookSignature(req) {
  const secret = env.MELDAPAY_WEBHOOK_SECRET;
  if (!secret || !req.rawBody) return false;
  const header = (env.MELDAPAY_SIGNATURE_HEADER || 'x-meldapay-signature').toLowerCase();
  const sig = String(req.headers[header] || '').replace(/^sha256=/, '');
  const expected = crypto.createHmac('sha256', secret).update(req.rawBody).digest('hex');
  if (sig.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

/* ================= METODE PEMBAYARAN MANUAL (QRIS & e-wallet) ================= */
/* Semua diatur lewat .env. QRIS memakai URL foto, e-wallet memakai nomor akun owner. Metode yang tidak diisi tidak ditampilkan. */
function paymentMethods() {
  const out = [];
  const qris = String(env.PAYMENT_QRIS_URL || '').trim();
  if (/^(https?:\/\/|\/)\S+$/i.test(qris)) {
    out.push({ id: 'qris', label: 'QRIS', kind: 'image', value: qris, holder: String(env.PAYMENT_QRIS_NAME || '').trim() });
  }
  for (const [id, label] of [['dana', 'DANA'], ['ovo', 'OVO'], ['gopay', 'GoPay']]) {
    const num = String(env['PAYMENT_' + id.toUpperCase() + '_NUMBER'] || '').trim();
    if (!num) continue;
    out.push({ id, label, kind: 'number', value: num, holder: String(env['PAYMENT_' + id.toUpperCase() + '_NAME'] || '').trim() });
  }
  return out;
}
const methodLabel = id => (paymentMethods().find(m => m.id === id) || {}).label || String(id || '').toUpperCase();
const meldaEnabled = () => { const k = String(env.MELDAPAY_API_KEY || '').trim(); return !!k && !/^isi_/i.test(k); };
const PROOF_MAX_CHARS = 600000;

/* Bukti transfer hanya dikirim ke admin, tidak ikut ke daftar topup user */
function publicTopup(t) {
  const { proof, ...rest } = t;
  return { ...rest, hasProof: !!proof };
}

/* Tambah saldo dari topup yang sudah dibayar (dipakai webhook Meldapay dan persetujuan admin) */
function creditTopup(topup) {
  topup.status = 'success';
  topup.paidAt = new Date().toISOString();
  const user = db.users[topup.username];
  if (user) user.balance = (user.balance || 0) + topup.amount;
  saveDb();
  if (user) {
    notifyChannel(
      `<b>TOPUP SUKSES</b>\n` +
      `Store: ${esc(STORE_NAME)}\n` +
      `User: ${esc(user.name)} (@${esc(user.username)})\n` +
      `Metode: ${esc(topup.manual ? methodLabel(topup.method) : 'Meldapay')}\n` +
      `Nominal: ${rp(topup.amount)}\n` +
      `Ref: ${esc(topup.externalId)}\n` +
      `Waktu: ${new Date(topup.paidAt).toLocaleString('id-ID')}`
    );
  }
  return user;
}

/* ================= PRODUK, KATEGORI, LINK ================= */
const LINK_RE = /^https?:\/\/\S+$/i;

/* Terima daftar link dari array atau teks (satu link per baris). Hanya http/https yang diterima. */
function parseLinks(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(/\r?\n/);
  const out = [];
  for (const raw of list) {
    const l = String(raw).trim();
    if (!l) continue;
    if (!LINK_RE.test(l)) throw new Error(`Link tidak valid: ${l.slice(0, 80)}`);
    if (!out.includes(l)) out.push(l);
  }
  return out;
}

/* Link yang sudah pernah dikirim ke pembeli tidak boleh masuk lagi ke daftar */
function soldLinks(productId) {
  return new Set(db.transactions.filter(t => t.productId === productId && t.deliveryLink).map(t => t.deliveryLink));
}

/* Stok: angka, atau unlimited (tidak terbatas). Produk dengan varian (mis. RAM) mengatur stok dan harga per varian. */
function avail(o) { return !!o.unlimited || o.stock > 0; }
/* Label durasi sewa */
function rentDurationLabel(unit, duration) {
  const n = Math.max(1, parseInt(duration, 10) || 1);
  if (unit === 'month') return n + ' Bulan';
  return n + ' Hari';
}
/* Hitung tanggal berakhir sewa dari sekarang */
function rentExpiresAt(unit, duration) {
  const d = new Date();
  const n = Math.max(1, parseInt(duration, 10) || 1);
  if (unit === 'month') d.setMonth(d.getMonth() + n);
  else d.setDate(d.getDate() + n);
  return d.toISOString();
}
/* Validasi & hitung harga sewa dari rate admin */
function calcRent(product, unit, duration) {
  const cfg = product.rentConfig || {};
  const u = unit === 'month' ? 'month' : 'day';
  const n = parseInt(duration, 10);
  if (!Number.isInteger(n) || n < 1) throw new Error('Durasi sewa tidak valid');
  if (u === 'month') {
    const rate = Math.max(0, parseInt(cfg.pricePerMonth, 10) || 0);
    if (!rate) throw new Error('Sewa per bulan belum diaktifkan admin');
    const min = Math.max(1, parseInt(cfg.minMonths, 10) || 1);
    const max = Math.max(min, parseInt(cfg.maxMonths, 10) || 24);
    if (n < min || n > max) throw new Error(`Durasi sewa bulan: ${min}–${max}`);
    return { unit: u, duration: n, price: rate * n, rate, label: rentDurationLabel(u, n) };
  }
  const rate = Math.max(0, parseInt(cfg.pricePerDay, 10) || 0);
  if (!rate) throw new Error('Sewa per hari belum diaktifkan admin');
  const min = Math.max(1, parseInt(cfg.minDays, 10) || 1);
  const max = Math.max(min, parseInt(cfg.maxDays, 10) || 365);
  if (n < min || n > max) throw new Error(`Durasi sewa hari: ${min}–${max}`);
  return { unit: u, duration: n, price: rate * n, rate, label: rentDurationLabel(u, n) };
}
function rentReady(product) {
  const c = product.rentConfig || {};
  return (parseInt(c.pricePerDay, 10) || 0) > 0 || (parseInt(c.pricePerMonth, 10) || 0) > 0;
}

function syncStock(p) {
  if (p.variants && p.variants.length) {
    for (const v of p.variants) v.inStock = avail(v);
    p.inStock = p.variants.some(v => v.inStock);
  } else {
    p.inStock = avail(p);
  }
}

/* Nama kategori yang sudah ada dipakai ulang (tidak membedakan huruf besar/kecil) */
function canonicalCat(name) {
  const hit = db.categories.find(c => c.toLowerCase() === name.toLowerCase());
  if (hit) return hit;
  db.categories.push(name);
  return name;
}

/* Link produk tidak pernah dikirim ke publik, hanya diberikan setelah transaksi */
function publicProduct(p) {
  const { links, panel, ...rest } = p;
  return rest;
}
/* Pengaturan panel ditampilkan ke admin tanpa kunci API: hanya tanda sudah diisi atau belum */
function adminProduct(p) {
  if (!p.panel) return p;
  const c = p.panel;
  return { ...p, panel: {
    domain: c.domain || '', nestId: c.nestId || '', eggId: c.eggId || '', locationId: c.locationId || '',
    nextId: c.nextId || 1, prefix: c.prefix || 'DAMS', memory: c.memory ?? 0, disk: c.disk ?? 0, cpu: c.cpu ?? 0,
    capikeySet: !!c.capikey, apikeySet: !!c.apikey
  } };
}

function handle(v) { return String(v || '').replace(/^@/, '').trim(); }

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  const username = token && db.sessions[token];
  const user = username && db.users[username];
  if (!user) return res.status(401).json({ error: 'Silakan masuk terlebih dahulu' });
  req.user = user;
  req.token = token;
  next();
}
function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Khusus admin' });
  next();
}
function newSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[token] = username;
  saveDb();
  return token;
}
function publicUser(u) {
  return { username: u.username, name: u.name, email: u.email || null, role: u.role, provider: u.provider, balance: u.balance || 0, avatar: u.avatar || null, hasPassword: !!u.passwordHash };
}

/* ================= APP ================= */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({
  limit: '4mb',
  verify: (req, res, buf) => { req.rawBody = buf; }
}));
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- Konfigurasi & state publik ---------- */
app.get('/api/state', (req, res) => {
  let user = null;
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (token && db.sessions[token] && db.users[db.sessions[token]]) user = db.users[db.sessions[token]];

  res.json({
    config: {
      storeName: STORE_NAME,
      googleClientId: env.GOOGLE_CLIENT_ID || '',
      payments: paymentMethods(),
      meldapay: meldaEnabled(),
      socials: {
        whatsapp: env.OWNER_WHATSAPP ? `https://wa.me/${env.OWNER_WHATSAPP.replace(/\D/g, '')}` : '',
        instagram: env.OWNER_INSTAGRAM ? `https://instagram.com/${handle(env.OWNER_INSTAGRAM)}` : '',
        telegram: env.OWNER_TELEGRAM ? `https://t.me/${handle(env.OWNER_TELEGRAM)}` : '',
        tiktok: env.OWNER_TIKTOK ? `https://www.tiktok.com/@${handle(env.OWNER_TIKTOK)}` : ''
      }
    },
    me: user ? publicUser(user) : null,
    categories: db.categories,
    products: db.products.map(publicProduct),
    transactions: user ? db.transactions.filter(t => t.username === user.username).slice().reverse().map(publicTrx) : [],
    topups: user ? db.topups.filter(t => t.username === user.username).slice().reverse().map(publicTopup) : []
  });
});

/* ---------- Auth ---------- */
app.post('/api/auth/register', (req, res) => {
  const name = String(req.body.name || '').trim();
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!name || !username || password.length < 6) return res.status(400).json({ error: 'Nama, username, dan password (min. 6 karakter) wajib diisi' });
  if (!/^[a-z0-9_.]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username hanya huruf, angka, titik, atau underscore' });
  if (db.users[username]) return res.status(409).json({ error: 'Username sudah dipakai' });
  db.users[username] = { username, name, role: 'user', provider: 'local', passwordHash: hashPw(password), balance: 0 };
  const token = newSession(username);
  res.json({ token, me: publicUser(db.users[username]) });
});

app.post('/api/auth/login', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const user = db.users[username];
  if (!user || !checkPw(req.body.password, user.passwordHash)) return res.status(401).json({ error: 'Username atau password salah' });
  res.json({ token: newSession(username), me: publicUser(user) });
});

/* Login Google: credential (ID token) dicek ke server Google, lalu dibuat sesi */
app.post('/api/auth/google', async (req, res) => {
  const credential = String(req.body.credential || '');
  if (!credential) return res.status(400).json({ error: 'Credential Google kosong' });
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(credential));
    const info = await r.json();
    if (!r.ok || info.aud !== env.GOOGLE_CLIENT_ID || !info.email || info.email_verified !== 'true') {
      return res.status(401).json({ error: 'Verifikasi Google gagal' });
    }
    const email = info.email.toLowerCase();
    const adminEmails = (env.ADMIN_EMAILS || '').split(',').map(s => s.trim().toLowerCase());
    let user = Object.values(db.users).find(u => u.provider === 'google' && u.googleEmail === email);
    if (!user) {
      const key = 'g_' + email;
      user = db.users[key] = { username: key, email, googleEmail: email, name: info.name || email, role: 'user', provider: 'google', balance: 0 };
    }
    user.role = adminEmails.includes(email) ? 'admin' : 'user';
    saveDb();
    res.json({ token: newSession(user.username), me: publicUser(user) });
  } catch (e) {
    res.status(502).json({ error: 'Gagal menghubungi Google' });
  }
});

app.post('/api/auth/logout', auth, (req, res) => {
  delete db.sessions[req.token];
  saveDb();
  res.json({ ok: true });
});

/* ---------- Foto profil (user dan admin) ---------- */
app.patch('/api/me/avatar', auth, (req, res) => {
  const img = req.body.img;
  if (img === null || img === '') {
    delete req.user.avatar;
  } else {
    if (typeof img !== 'string' || !/^data:image\/(png|jpe?g|webp|gif);base64,/i.test(img)) {
      return res.status(400).json({ error: 'File harus berupa gambar (PNG, JPG, WEBP, atau GIF)' });
    }
    if (img.length > AVATAR_MAX_CHARS) return res.status(400).json({ error: 'Ukuran foto terlalu besar' });
    req.user.avatar = img;
  }
  saveDb();
  res.json({ me: publicUser(req.user) });
});

/* ---------- Edit profil: nama, username, email, password ---------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function renameUser(oldName, newName) {
  const u = db.users[oldName];
  delete db.users[oldName];
  u.username = newName;
  db.users[newName] = u;
  for (const t in db.sessions) if (db.sessions[t] === oldName) db.sessions[t] = newName;
  for (const t of db.transactions) if (t.username === oldName) t.username = newName;
  for (const t of db.topups) if (t.username === oldName) t.username = newName;
}

app.patch('/api/me/profile', auth, (req, res) => {
  const u = req.user;
  const b = req.body || {};
  const fail = (code, msg) => res.status(code).json({ error: msg });

  /* Validasi semua dulu, baru ubah data, supaya tidak ada perubahan setengah jalan */
  let name = u.name, email = u.email || null, newUsername = u.username;

  if ('name' in b) {
    name = String(b.name || '').trim().replace(/\s+/g, ' ');
    if (!name || name.length > 40) return fail(400, 'Nama wajib diisi (maksimal 40 karakter)');
  }
  if ('username' in b) {
    newUsername = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9_.]{3,20}$/.test(newUsername)) return fail(400, 'Username 3-20 karakter: huruf, angka, titik, atau underscore');
    if (newUsername !== u.username && db.users[newUsername]) return fail(409, 'Username sudah dipakai');
  }
  if ('email' in b && u.provider !== 'google') {
    email = String(b.email || '').trim().toLowerCase() || null;
    if (email && !EMAIL_RE.test(email)) return fail(400, 'Format email tidak valid');
    if (email && Object.values(db.users).some(x => x !== u && (x.email || '').toLowerCase() === email)) return fail(409, 'Email sudah dipakai akun lain');
  }
  const newPw = b.newPassword ? String(b.newPassword) : '';
  if (newPw) {
    if (newPw.length < 6) return fail(400, 'Password baru minimal 6 karakter');
    if (u.passwordHash && !checkPw(b.currentPassword || '', u.passwordHash)) return fail(401, 'Password saat ini salah');
  }

  u.name = name;
  if (u.provider !== 'google') { if (email) u.email = email; else delete u.email; }
  if (newPw) { u.passwordHash = hashPw(newPw); u.pwChanged = true; }
  if (newUsername !== u.username) renameUser(u.username, newUsername);
  saveDb();
  res.json({ me: publicUser(db.users[newUsername]) });
});

/* ---------- Topup saldo: Meldapay (otomatis) atau QRIS / e-wallet (verifikasi admin) ---------- */
app.post('/api/topup', auth, async (req, res) => {
  const amount = Math.floor(Number(req.body.amount));
  if (!(amount >= 10000 && amount <= 5000000)) return res.status(400).json({ error: 'Nominal topup antara Rp10.000 dan Rp5.000.000' });

  const method = String(req.body.method || (meldaEnabled() ? 'meldapay' : '')).toLowerCase();
  const externalId = 'TOP' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

  if (method !== 'meldapay') {
    if (!paymentMethods().some(m => m.id === method)) return res.status(400).json({ error: 'Metode pembayaran tidak tersedia' });
    const open = db.topups.filter(t => t.manual && t.username === req.user.username && ['pending', 'verifying'].includes(t.status)).length;
    if (open >= 5) return res.status(429).json({ error: 'Masih ada top up yang belum selesai. Selesaikan atau batalkan dulu.' });
    const topup = { externalId, username: req.user.username, amount, status: 'pending', manual: true, method, createdAt: new Date().toISOString() };
    db.topups.push(topup);
    saveDb();
    return res.json({ externalId, manual: true });
  }

  if (!meldaEnabled()) return res.status(400).json({ error: 'Pembayaran otomatis belum diaktifkan' });
  let pay;
  try {
    pay = await meldaCreatePayment({ amount, externalId, description: `Topup saldo ${STORE_NAME}` });
  } catch (e) {
    return res.status(502).json({ error: 'Gagal membuat pembayaran: ' + e.message });
  }
  if (!pay.paymentUrl) return res.status(502).json({ error: 'Meldapay tidak mengembalikan link pembayaran' });

  db.topups.push({
    externalId, username: req.user.username, amount, status: 'pending', method: 'meldapay',
    paymentUrl: pay.paymentUrl, providerId: pay.providerId, createdAt: new Date().toISOString()
  });
  saveDb();
  res.json({ externalId, paymentUrl: pay.paymentUrl });
});

/* User menekan "Saya sudah bayar" (bukti transfer opsional), lalu admin memverifikasi */
function ownManualTopup(req) {
  return db.topups.find(x => x.externalId === req.params.id && x.username === req.user.username && x.manual);
}
app.post('/api/topup/:id/confirm', auth, (req, res) => {
  const t = ownManualTopup(req);
  if (!t) return res.status(404).json({ error: 'Top up tidak ditemukan' });
  if (!['pending', 'verifying'].includes(t.status)) return res.status(400).json({ error: 'Top up ini sudah diproses' });
  const proof = req.body.proof;
  if (proof) {
    if (typeof proof !== 'string' || !/^data:image\/(png|jpe?g|webp);base64,/i.test(proof)) return res.status(400).json({ error: 'Bukti harus berupa gambar (PNG, JPG, atau WEBP)' });
    if (proof.length > PROOF_MAX_CHARS) return res.status(400).json({ error: 'Ukuran bukti terlalu besar' });
    t.proof = proof;
  }
  const first = t.status === 'pending';
  t.status = 'verifying';
  t.confirmedAt = new Date().toISOString();
  saveDb();
  if (first) {
    notifyOwner(
      `<b>TOPUP MENUNGGU VERIFIKASI</b>\n` +
      `Pembeli: ${esc(req.user.name)} (@${esc(req.user.username)})\n` +
      `Metode: ${esc(methodLabel(t.method))}\n` +
      `Nominal: ${rp(t.amount)}\n` +
      `Ref: ${esc(t.externalId)}\n` +
      `Cek mutasi, lalu setujui di Dashboard > Topup Menunggu Verifikasi.`
    );
  }
  res.json({ topup: publicTopup(t) });
});

app.post('/api/topup/:id/cancel', auth, (req, res) => {
  const t = ownManualTopup(req);
  if (!t) return res.status(404).json({ error: 'Top up tidak ditemukan' });
  if (t.status !== 'pending') return res.status(400).json({ error: 'Top up yang sudah dikonfirmasi tidak bisa dibatalkan' });
  t.status = 'cancelled';
  saveDb();
  res.json({ ok: true });
});

/* Webhook dari Meldapay: wajib lolos verifikasi signature HMAC */
app.post('/api/webhook/meldapay', async (req, res) => {
  if (!verifyWebhookSignature(req)) return res.status(401).json({ error: 'Signature tidak valid' });

  const body = req.body || {};
  const data = body.data || body;
  const externalId = data.external_id || data.reference || body.external_id;
  const status = String(data.status || body.status || body.event || '').toLowerCase();

  const topup = db.topups.find(t => t.externalId === externalId);
  if (!topup) return res.status(404).json({ error: 'Topup tidak ditemukan' });
  if (topup.status === 'success') return res.json({ ok: true, duplicate: true });

  const paid = ['paid', 'success', 'succeeded', 'settlement', 'completed', 'payment.success'].includes(status);
  const failed = ['failed', 'expired', 'cancelled', 'canceled', 'payment.failed'].includes(status);

  if (paid) {
    /* Nominal diambil dari database, bukan dari body webhook */
    creditTopup(topup);
  } else if (failed) {
    topup.status = 'failed';
    saveDb();
  }
  res.json({ ok: true });
});

/* ---------- Pembelian: saldo akun, atau QRIS / e-wallet (menunggu verifikasi admin) ---------- */
/* ================= PANEL PTERODACTYL ================= */
/* Kunci API disimpan terenkripsi (AES-256-GCM). Kunci diambil dari DATA_KEY di .env, atau dibuat otomatis di data/.key */
let _dataKey = null;
function dataKey() {
  if (_dataKey) return _dataKey;
  if (env.DATA_KEY) { _dataKey = crypto.createHash('sha256').update(String(env.DATA_KEY)).digest(); return _dataKey; }
  const file = path.join(__dirname, 'data', '.key');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  _dataKey = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  return _dataKey;
}
function enc(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', dataKey(), iv);
  const data = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map(b => b.toString('hex')).join(':');
}
function dec(v) {
  if (!v) return '';
  const [iv, tag, data] = String(v).split(':').map(h => Buffer.from(h, 'hex'));
  const d = crypto.createDecipheriv('aes-256-gcm', dataKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString('utf8');
}

function normDomain(d) {
  let s = String(d || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('Domain panel belum diisi');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  return s;
}
function panelReady(cfg) {
  return !!(cfg && cfg.domain && cfg.capikey && cfg.nestId && cfg.eggId && cfg.locationId);
}
async function pteroCall(domain, key, method, route, body) {
  const r = await fetch(normDomain(domain) + route, {
    method,
    headers: { 'Authorization': 'Bearer ' + key, 'Accept': 'application/json', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = Array.isArray(data.errors) ? data.errors.map(e => e.detail).filter(Boolean).join(', ') : (data.message || ('HTTP ' + r.status));
    throw new Error(msg);
  }
  return data;
}
const pteroApp = (cfg, method, route, body) => pteroCall(cfg.domain, dec(cfg.capikey), method, route, body);

/* Cari allocation (IP:port) kosong di node yang ada di location pilihan */
async function pickAllocation(cfg) {
  const loc = await pteroApp(cfg, 'GET', `/api/application/locations/${cfg.locationId}?include=nodes`);
  const nodes = ((loc.attributes.relationships || {}).nodes || {}).data || [];
  if (!nodes.length) throw new Error('Tidak ada node di location ini');
  for (const n of nodes) {
    const nodeId = n.attributes.id;
    for (let page = 1; page <= 10; page++) {
      const res = await pteroApp(cfg, 'GET', `/api/application/nodes/${nodeId}/allocations?page=${page}`);
      const free = (res.data || []).find(a => !a.attributes.assigned);
      if (free) return free.attributes.id;
      const pg = (res.meta || {}).pagination;
      if (!pg || pg.current_page >= pg.total_pages) break;
    }
  }
  throw new Error('Tidak ada allocation kosong di node location ini');
}

/* Buat user panel (username & password dari pembeli), lalu server sesuai egg */
async function createPanel(product, panelUser, panelPass) {
  const cfg = product.panel;
  const email = `${panelUser}@${env.PANEL_EMAIL_DOMAIN || 'damsstore.com'}`;
  const u = await pteroApp(cfg, 'POST', '/api/application/users', {
    email, username: panelUser, first_name: panelUser, last_name: 'DAMS', password: panelPass, language: 'en'
  });
  const userId = u.attributes.id;
  const egg = (await pteroApp(cfg, 'GET', `/api/application/nests/${cfg.nestId}/eggs/${cfg.eggId}?include=variables`)).attributes;
  const environment = {};
  for (const v of ((egg.relationships || {}).variables || {}).data || []) {
    environment[v.attributes.env_variable] = v.attributes.default_value ?? '';
  }
  const dockerImage = egg.docker_image || Object.values(egg.docker_images || {})[0];
  const allocation = await pickAllocation(cfg);
  const serverName = `${cfg.prefix || 'DAMS'}-${cfg.nextId || 1}`;
  const srv = await pteroApp(cfg, 'POST', '/api/application/servers', {
    name: serverName, user: userId, egg: Number(cfg.eggId), docker_image: dockerImage, startup: egg.startup, environment,
    limits: { memory: Number(cfg.memory) || 0, swap: 0, disk: Number(cfg.disk) || 0, io: 500, cpu: Number(cfg.cpu) || 0 },
    feature_limits: { databases: 0, allocations: 1, backups: 0 },
    allocation: { default: allocation }
  });
  return { serverName, serverId: srv.attributes.identifier || srv.attributes.id, login: normDomain(cfg.domain) };
}

/* Antrean: pembuatan panel dikerjakan satu per satu supaya tidak bentrok memakai allocation yang sama */
let provQueue = Promise.resolve();
function queueProvision(trxId) {
  provQueue = provQueue.then(() => provisionPanel(trxId)).catch(e => console.error('[panel]', e.message));
  return provQueue;
}

async function provisionPanel(trxId) {
  const trx = db.transactions.find(t => t.id === trxId);
  const product = trx && db.products.find(p => p.id === trx.productId);
  if (!trx || !product || !product.panel || trx.status !== 'Diproses') return;
  try {
    if (!panelReady(product.panel)) throw new Error('Pengaturan panel belum lengkap');
    const pass = dec(trx.panelPass);
    if (!trx.panelUser || !pass) throw new Error('Data login panel tidak ada');
    const r = await createPanel(product, trx.panelUser, pass);
    product.panel.nextId = (Number(product.panel.nextId) || 1) + 1;
    trx.status = 'Berhasil';
    trx.panelPass = null;
    trx.adminNote = null;
    trx.deliveryText = `Panel kamu sudah dibuat.\nLogin: ${r.login}\nUsername: ${trx.panelUser}\nPassword: ${pass}\nNama server: ${r.serverName}\nID server: ${r.serverId}`;
    saveDb();
    notifyChannel(
      `<b>TRANSAKSI SUKSES</b>\nStore: ${esc(STORE_NAME)}\nProduk: ${esc(trx.name)}\nHarga: ${rp(trx.price)}\nStatus: Panel dibuat otomatis\nID: ${esc(trx.id)}`
    );
  } catch (e) {
    console.error('[panel]', trx.id, e.message);
    if (trx.manual) {
      /* Pesanan sudah dibayar: admin bisa coba ulang, atau kirim data panel secara manual */
      trx.status = 'Menunggu admin';
      trx.adminNote = 'Gagal membuat panel: ' + e.message;
      saveDb();
      notifyOwner(
        `<b>PANEL GAGAL DIBUAT</b>\nProduk: ${esc(trx.name)}\nPembeli: ${esc(trx.username)}\nID: ${esc(trx.id)}\n` +
        `Alasan: ${esc(e.message)}\nCoba ulang dari Dashboard, atau kirim data panel secara manual.`
      );
    } else {
      /* Saldo dan stok dikembalikan, pembeli bisa mencoba lagi */
      const user = db.users[trx.username];
      if (user) user.balance = (user.balance || 0) + trx.price;
      if (!product.unlimited) product.stock += 1;
      syncStock(product);
      trx.status = 'Gagal';
      trx.panelPass = null;
      trx.adminNote = 'Gagal membuat panel: ' + e.message;
      trx.deliveryText = 'Pembuatan panel gagal. Saldo kamu sudah dikembalikan, silakan coba lagi.';
      saveDb();
      notifyOwner(
        `<b>PANEL GAGAL DIBUAT</b>\nProduk: ${esc(trx.name)}\nPembeli: ${esc(trx.username)}\nID: ${esc(trx.id)}\n` +
        `Alasan: ${esc(e.message)}\nSaldo sudah dikembalikan ke pembeli.`
      );
    }
  }
}

const ORDER_OPEN = ['Menunggu pembayaran', 'Verifikasi admin'];
const newTrxId = () => 'TRX' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();

/* Data transaksi yang dikirim ke browser: link cadangan dan bukti transfer tidak ikut */
function publicTrx(t) {
  const { reservedLink, proof, panelPass, ...rest } = t;
  return { ...rest, hasProof: !!proof };
}

function ownOrder(req) {
  return db.transactions.find(t => t.id === req.params.id && t.username === req.user.username && t.manual);
}

/* Pesanan manual dibatalkan atau ditolak: stok dan link dikembalikan ke produk */
function releaseOrder(trx, status) {
  const product = db.products.find(p => p.id === trx.productId);
  if (product) {
    const target = trx.variantId ? product.variants.find(v => v.id === trx.variantId) : product;
    if (target && !target.unlimited) target.stock += 1;
    /* Unlimited memakai link bersama: jangan kembalikan link ke antrian */
    if (trx.reservedLink && !product.unlimited) product.links.unshift(trx.reservedLink);
    syncStock(product);
  }
  trx.reservedLink = null;
  trx.status = status;
  saveDb();
}

app.post('/api/purchase', auth, async (req, res) => {
  const product = db.products.find(p => p.id === req.body.productId);
  if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan' });

  /* Produk bervarian (mis. RAM): harga dan stok diambil dari varian yang dipilih */
  let variant = null;
  if (product.variants.length) {
    variant = product.variants.find(v => v.id === req.body.variantId);
    if (!variant) return res.status(400).json({ error: 'Pilih varian terlebih dahulu' });
  }
  const target = variant || product;
  if (!avail(target)) return res.status(400).json({ error: 'Stok habis' });
  let price = target === variant ? variant.price : product.price;

  /* Produk sewa: unit (hari/bulan) + jumlah, harga = rate admin × jumlah */
  let rentInfo = null;
  let rentMeta = {};
  if (product.type === 'rent') {
    if (!rentReady(product)) return res.status(400).json({ error: 'Harga sewa belum diatur oleh admin' });
    try {
      rentInfo = calcRent(product, req.body.rentUnit, req.body.rentDuration);
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    price = rentInfo.price;
    rentMeta = {
      rentUnit: rentInfo.unit,
      rentDuration: rentInfo.duration,
      rentRate: rentInfo.rate,
      rentLabel: rentInfo.label,
      rentExpiresAt: null
    };
  }

  /* Produk panel: pembeli menentukan username dan password panelnya sendiri */
  let panelUser = null, panelPass = null;
  if (product.type === 'panel') {
    if (!panelReady(product.panel)) return res.status(400).json({ error: 'Panel belum diatur oleh admin' });
    const pu = String(req.body.panelUser || '').trim().toLowerCase();
    const pp = String(req.body.panelPass || '');
    if (!/^[a-z0-9_]{3,20}$/.test(pu)) return res.status(400).json({ error: 'Username panel 3-20 karakter: huruf kecil, angka, atau underscore' });
    if (pp.length < 8 || pp.length > 64) return res.status(400).json({ error: 'Password panel 8-64 karakter' });
    panelUser = pu; panelPass = pp;
  }

  const user = req.user;
  const method = String(req.body.method || 'saldo').toLowerCase();
  const manual = method !== 'saldo';
  if (manual) {
    if (!paymentMethods().some(m => m.id === method)) return res.status(400).json({ error: 'Metode pembayaran tidak tersedia' });
    const open = db.transactions.filter(t => t.manual && t.username === user.username && ORDER_OPEN.includes(t.status)).length;
    if (open >= 5) return res.status(429).json({ error: 'Masih ada pesanan yang belum selesai. Selesaikan atau batalkan dulu.' });
  } else {
    if ((user.balance || 0) < price) return res.status(402).json({ error: 'Saldo tidak cukup, silakan top up terlebih dahulu' });
    user.balance -= price;
  }

  /* Stok berkurang 1 saat pesanan dibuat (kecuali unlimited). Langkah ini sinkron (tanpa await), jadi dua pembeli tidak bisa mengambil stok terakhir bersamaan. */
  if (!target.unlimited) target.stock -= 1;
  syncStock(product);

  const itemName = variant
    ? `${product.name} (${variant.label})`
    : (rentInfo ? `${product.name} (${rentInfo.label})` : product.name);
  const isFile = product.type === 'file' || product.type === 'rent';
  /* Unlimited: satu link dipakai bersama semua pembeli. Stok terbatas: tiap pembeli ambil link berbeda dari daftar. */
  const link = isFile
    ? (product.unlimited ? (product.links[0] || null) : (product.links.shift() || null))
    : null;

  /* Pesanan QRIS / e-wallet: link ditahan dulu, baru diberikan setelah admin memverifikasi */
  if (manual) {
    const order = {
      id: newTrxId(), username: user.username, productId: product.id, variantId: variant ? variant.id : null,
      name: itemName, variantLabel: variant ? variant.label : null, price, type: product.type,
      manual: true, method, status: 'Menunggu pembayaran', reservedLink: link, panelUser, panelPass: panelPass ? enc(panelPass) : null,
      deliveryLink: null, deliveryText: null, createdAt: new Date().toISOString(),
      ...rentMeta
    };
    db.transactions.push(order);
    saveDb();
    return res.json({ transaction: publicTrx(order), balance: user.balance });
  }

  if (product.type === 'panel') {
    const ptrx = {
      id: newTrxId(), username: user.username, productId: product.id, variantId: null, name: itemName,
      variantLabel: null, price, type: 'panel', status: 'Diproses', deliveryLink: null, deliveryText: null,
      panelUser, panelPass: enc(panelPass), createdAt: new Date().toISOString()
    };
    db.transactions.push(ptrx);
    saveDb();
    queueProvision(ptrx.id);
    return res.json({ transaction: publicTrx(ptrx), balance: user.balance });
  }

  const delivered = !!link;
  if (product.type === 'rent' && rentInfo) {
    rentMeta.rentExpiresAt = rentExpiresAt(rentInfo.unit, rentInfo.duration);
  }
  const trx = {
    id: newTrxId(),
    username: user.username,
    productId: product.id,
    variantId: variant ? variant.id : null,
    name: itemName,
    variantLabel: variant ? variant.label : null,
    price,
    type: product.type,
    status: delivered ? 'Berhasil' : 'Menunggu admin',
    deliveryLink: link,
    deliveryText: null,
    createdAt: new Date().toISOString(),
    ...rentMeta
  };
  db.transactions.push(trx);
  saveDb();

  if (!delivered) {
    notifyOwner(
      `<b>${isFile ? 'PESANAN MENUNGGU LINK' : 'PESANAN AKUN PREMIUM BARU'}</b>\n` +
      `Produk: ${esc(itemName)}\n` +
      `Pembeli: ${esc(user.name)} (@${esc(user.username)})\n` +
      `Harga: ${rp(price)}\n` +
      `ID Transaksi: ${esc(trx.id)}\n` +
      (isFile
        ? `Link untuk produk ini sudah habis. Tambahkan link di menu Kelola, lalu kirim manual lewat menu Pesanan Menunggu Pengiriman di Dashboard.`
        : `Kirim akun ke pembeli lewat menu Pesanan Menunggu Pengiriman di Dashboard.`)
    );
  }
  notifyChannel(
    `<b>TRANSAKSI SUKSES</b>\n` +
    `Store: ${esc(STORE_NAME)}\n` +
    `Produk: ${esc(itemName)}\n` +
    `Harga: ${rp(price)}\n` +
    `Status: ${delivered ? 'Terkirim otomatis' : 'Menunggu pengiriman admin'}\n` +
    `ID: ${esc(trx.id)}`
  );

  res.json({ transaction: trx, balance: user.balance });
});

/* User menekan "Saya sudah bayar" pada pesanan QRIS / e-wallet (bukti transfer opsional) */
app.post('/api/purchase/:id/confirm', auth, (req, res) => {
  const t = ownOrder(req);
  if (!t) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
  if (!ORDER_OPEN.includes(t.status)) return res.status(400).json({ error: 'Pesanan ini sudah diproses' });
  const proof = req.body.proof;
  if (proof) {
    if (typeof proof !== 'string' || !/^data:image\/(png|jpe?g|webp);base64,/i.test(proof)) return res.status(400).json({ error: 'Bukti harus berupa gambar (PNG, JPG, atau WEBP)' });
    if (proof.length > PROOF_MAX_CHARS) return res.status(400).json({ error: 'Ukuran bukti terlalu besar' });
    t.proof = proof;
  }
  const first = t.status === 'Menunggu pembayaran';
  t.status = 'Verifikasi admin';
  t.confirmedAt = new Date().toISOString();
  saveDb();
  if (first) {
    notifyOwner(
      `<b>PESANAN MENUNGGU VERIFIKASI</b>\n` +
      `Produk: ${esc(t.name)}\n` +
      `Pembeli: ${esc(req.user.name)} (@${esc(req.user.username)})\n` +
      `Metode: ${esc(methodLabel(t.method))}\n` +
      `Harga: ${rp(t.price)}\n` +
      `ID: ${esc(t.id)}\n` +
      `Cek mutasi, lalu setujui di Dashboard > Pesanan Menunggu Verifikasi.`
    );
  }
  res.json({ transaction: publicTrx(t) });
});

app.post('/api/purchase/:id/cancel', auth, (req, res) => {
  const t = ownOrder(req);
  if (!t) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
  if (t.status !== 'Menunggu pembayaran') return res.status(400).json({ error: 'Pesanan yang sudah dikonfirmasi tidak bisa dibatalkan' });
  releaseOrder(t, 'Dibatalkan');
  res.json({ ok: true });
});

/* ---------- Admin: kategori ---------- */
app.post('/api/admin/categories', auth, adminOnly, (req, res) => {
  const name = String(req.body.name || '').trim().replace(/\s+/g, ' ');
  if (!name) return res.status(400).json({ error: 'Nama kategori wajib diisi' });
  if (name.length > 30) return res.status(400).json({ error: 'Nama kategori maksimal 30 karakter' });
  if (name.toLowerCase() === 'semua') return res.status(400).json({ error: '"Semua" dipakai untuk menampilkan semua produk, pilih nama lain' });
  if (db.categories.some(c => c.toLowerCase() === name.toLowerCase())) return res.status(409).json({ error: 'Kategori sudah ada' });
  db.categories.push(name);
  saveDb();
  res.json({ categories: db.categories });
});

app.delete('/api/admin/categories/:name', auth, adminOnly, (req, res) => {
  const name = req.params.name;
  if (!db.categories.includes(name)) return res.status(404).json({ error: 'Kategori tidak ditemukan' });
  const used = db.products.filter(p => p.cat === name).length;
  if (used) return res.status(409).json({ error: `Kategori masih dipakai ${used} produk. Pindahkan produknya ke kategori lain dulu.` });
  db.categories = db.categories.filter(c => c !== name);
  saveDb();
  res.json({ categories: db.categories });
});

/* ---------- Admin: produk ---------- */
app.get('/api/admin/products', auth, adminOnly, (req, res) => res.json({ products: db.products.map(adminProduct) }));

app.post('/api/admin/products', auth, adminOnly, (req, res) => {
  const b = req.body;
  const price = parseInt(b.price, 10);
  const name = String(b.name || '').trim();
  const cat = String(b.cat || '').trim();
  if (!name || !cat || isNaN(price)) return res.status(400).json({ error: 'Nama, kategori, dan harga wajib diisi' });
  if (cat.toLowerCase() === 'semua') return res.status(400).json({ error: 'Kategori "Semua" tidak bisa dipakai untuk produk' });
  let links;
  try { links = parseLinks(b.links ?? b.customLink); } catch (e) { return res.status(400).json({ error: e.message }); }
  /* Panel & sewa biasanya unlimited slot; file unlimited memakai 1 link bersama */
  const unlimited = b.unlimited === true || b.type === 'panel';
  const stock = unlimited ? 0 : ((b.stock === undefined || b.stock === '') ? (links.length || 0) : Number(b.stock));
  if (!Number.isInteger(stock) || stock < 0 || stock > 999999) return res.status(400).json({ error: 'Stok harus bilangan bulat 0 atau lebih' });
  if (unlimited && (b.type === 'file' || b.type === 'rent') && links.length > 1) {
    return res.status(400).json({ error: 'Stok unlimited cukup 1 link saja (link yang sama dikirim ke semua pembeli)' });
  }

  const ptype = ['account', 'panel', 'rent'].includes(b.type) ? b.type : 'file';
  const p = {
    id: 'p' + Date.now().toString(36),
    name, cat: canonicalCat(cat), price: Math.max(0, price),
    stock, unlimited, variants: [], rentConfig: { pricePerDay: 0, pricePerMonth: 0, minDays: 1, maxDays: 365, minMonths: 1, maxMonths: 24 }, inStock: unlimited || stock > 0, popular: b.popular === true, icon: b.icon || 'package', img: b.img || null,
    type: ptype,
    links,
    desc: String(b.desc || '').trim() || '-'
  };
  db.products.push(p);
  saveDb();
  res.json({ product: p });
});

app.patch('/api/admin/products/:id', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Produk tidak ditemukan' });

  /* Validasi dulu supaya tidak ada perubahan setengah jalan */
  let cat = null, links = null;
  if ('cat' in req.body) {
    cat = String(req.body.cat || '').trim();
    if (!cat || cat.toLowerCase() === 'semua') return res.status(400).json({ error: 'Kategori tidak valid' });
  }
  if ('links' in req.body) {
    try { links = parseLinks(req.body.links); } catch (e) { return res.status(400).json({ error: e.message }); }
  }

  let unlimited = null;
  if ('unlimited' in req.body) unlimited = req.body.unlimited === true;

  /* Set stok: jumlah stok produk (bilangan bulat 0 atau lebih) */
  let stock = null;
  if ('stock' in req.body) {
    stock = Number(req.body.stock);
    if (req.body.stock === '' || !Number.isInteger(stock) || stock < 0 || stock > 999999) return res.status(400).json({ error: 'Stok harus bilangan bulat 0 atau lebih' });
  }

  const allowed = ['name', 'price', 'popular', 'icon', 'img', 'type', 'desc'];
  for (const k of allowed) if (k in req.body) p[k] = req.body[k];
  if (cat !== null) p.cat = canonicalCat(cat);
  if (links !== null) {
    const sold = soldLinks(p.id);
    p.links = links.filter(l => !sold.has(l));
  }
  p.price = Math.max(0, parseInt(p.price, 10) || 0);
  p.popular = !!p.popular;
  if (stock !== null) p.stock = stock;
  if (unlimited !== null) p.unlimited = unlimited;
  /* Unlimited file/rent: cukup satu link bersama */
  if (p.unlimited && (p.type === 'file' || p.type === 'rent') && p.links.length > 1) {
    p.links = p.links.slice(0, 1);
  }
  if ('type' in req.body && ['account', 'panel', 'rent', 'file'].includes(req.body.type)) {
    p.type = req.body.type;
  }
  if (!p.rentConfig || typeof p.rentConfig !== 'object') {
    p.rentConfig = { pricePerDay: 0, pricePerMonth: 0, minDays: 1, maxDays: 365, minMonths: 1, maxMonths: 24 };
  }
  syncStock(p);
  saveDb();
  res.json({ product: p });
});

/* ---------- Admin: varian produk (mis. RAM 1GB-10GB + Unlimited), harga dan stok per varian ---------- */
function parseVariant(b, base) {
  const out = { ...base };
  if ('label' in b) {
    const l = String(b.label || '').trim().replace(/\s+/g, ' ');
    if (!l || l.length > 30) throw new Error('Nama varian wajib diisi (maksimal 30 karakter)');
    out.label = l;
  }
  if ('price' in b) {
    const n = Number(b.price);
    if (b.price === '' || !Number.isInteger(n) || n < 0 || n > 1e9) throw new Error('Harga varian harus bilangan bulat 0 atau lebih');
    out.price = n;
  }
  if ('unlimited' in b) out.unlimited = b.unlimited === true;
  if ('stock' in b) {
    const n = Number(b.stock);
    if (b.stock === '' || !Number.isInteger(n) || n < 0 || n > 999999) throw new Error('Stok varian harus bilangan bulat 0 atau lebih');
    out.stock = n;
  }
  return out;
}
const sameLabel = (a, b) => a.toLowerCase() === b.toLowerCase();

app.post('/api/admin/products/:id/variants', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Produk tidak ditemukan' });
  const items = Array.isArray(req.body.items) ? req.body.items : [req.body];
  if (!items.length || items.length > 40) return res.status(400).json({ error: 'Jumlah varian tidak valid (maksimal 40 sekali buat)' });
  const added = [];
  try {
    for (const it of items) {
      if (!('label' in it) || !('price' in it)) throw new Error('Nama dan harga varian wajib diisi');
      const v = parseVariant(it, { stock: 0, unlimited: false });
      if (p.variants.some(x => sameLabel(x.label, v.label)) || added.some(x => sameLabel(x.label, v.label))) continue;
      added.push({ id: 'v' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), ...v });
    }
  } catch (e) { return res.status(400).json({ error: e.message }); }
  if (!added.length) return res.status(409).json({ error: 'Varian dengan nama itu sudah ada' });
  if (p.variants.length + added.length > 60) return res.status(400).json({ error: 'Maksimal 60 varian per produk' });
  p.variants.push(...added);
  syncStock(p);
  saveDb();
  res.json({ product: p, added: added.length });
});

app.patch('/api/admin/products/:id/variants/:vid', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  const v = p && p.variants.find(x => x.id === req.params.vid);
  if (!v) return res.status(404).json({ error: 'Varian tidak ditemukan' });
  let upd;
  try { upd = parseVariant(req.body, v); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (p.variants.some(x => x !== v && sameLabel(x.label, upd.label))) return res.status(409).json({ error: 'Nama varian sudah dipakai' });
  Object.assign(v, upd);
  syncStock(p);
  saveDb();
  res.json({ product: p });
});

app.delete('/api/admin/products/:id/variants/:vid', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p || !p.variants.some(x => x.id === req.params.vid)) return res.status(404).json({ error: 'Varian tidak ditemukan' });
  p.variants = p.variants.filter(x => x.id !== req.params.vid);
  syncStock(p);
  saveDb();
  res.json({ product: p });
});

/* ---------- Admin: pengaturan sewa (harga per hari / per bulan) ---------- */
function parseRentConfig(b, base) {
  const out = { ...(base || { pricePerDay: 0, pricePerMonth: 0, minDays: 1, maxDays: 365, minMonths: 1, maxMonths: 24 }) };
  const intField = (key, min, max, label) => {
    if (!(key in b)) return;
    const n = Number(b[key]);
    if (b[key] === '' || !Number.isInteger(n) || n < min || n > max) throw new Error(`${label} tidak valid`);
    out[key] = n;
  };
  intField('pricePerDay', 0, 1e9, 'Harga per hari');
  intField('pricePerMonth', 0, 1e9, 'Harga per bulan');
  intField('minDays', 1, 3650, 'Min hari');
  intField('maxDays', 1, 3650, 'Max hari');
  intField('minMonths', 1, 120, 'Min bulan');
  intField('maxMonths', 1, 120, 'Max bulan');
  if (out.maxDays < out.minDays) out.maxDays = out.minDays;
  if (out.maxMonths < out.minMonths) out.maxMonths = out.minMonths;
  return out;
}

app.patch('/api/admin/products/:id/rent', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'Produk tidak ditemukan' });
  if (p.type !== 'rent') return res.status(400).json({ error: 'Hanya produk jenis Sewa yang punya pengaturan sewa' });
  let cfg;
  try { cfg = parseRentConfig(req.body, p.rentConfig); } catch (e) { return res.status(400).json({ error: e.message }); }
  p.rentConfig = cfg;
  const rates = [cfg.pricePerDay, cfg.pricePerMonth].filter(n => n > 0);
  if (rates.length) p.price = Math.min(...rates);
  saveDb();
  res.json({ product: p });
});

/* Pengaturan panel: hanya admin yang bisa melihat, kunci API tidak pernah dikembalikan setelah disimpan */
app.patch('/api/admin/products/:id/panel', auth, adminOnly, (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p || p.type !== 'panel') return res.status(404).json({ error: 'Produk panel tidak ditemukan' });
  const b = req.body || {};
  const next = { ...(p.panel || {}) };
  try {
    if ('domain' in b && String(b.domain || '').trim()) {
      const d = String(b.domain).trim();
      if (!/^(https?:\/\/)?[a-z0-9.-]+(:\d+)?(\/\S*)?$/i.test(d)) throw new Error('Format domain tidak valid');
      next.domain = normDomain(d);
    }
    const intField = (k, min, max) => {
      if (!(k in b) || b[k] === '' || b[k] === null) return;
      const n = Number(b[k]);
      if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${k} harus bilangan bulat ${min}-${max}`);
      next[k] = n;
    };
    intField('nestId', 1, 1e6);
    intField('eggId', 1, 1e6);
    intField('locationId', 1, 1e6);
    intField('nextId', 1, 1e9);
    intField('memory', 0, 1e7);
    intField('disk', 0, 1e7);
    intField('cpu', 0, 10000);
    if ('prefix' in b && String(b.prefix || '').trim()) next.prefix = String(b.prefix).trim().slice(0, 20);
    if (String(b.capikey || '').trim()) next.capikey = enc(String(b.capikey).trim());
    if (String(b.apikey || '').trim()) next.apikey = enc(String(b.apikey).trim());
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  p.panel = next;
  saveDb();
  res.json({ ok: true });
});

/* Tes koneksi ke panel: Application API (wajib) dan Client API (jika diisi) */
app.post('/api/admin/products/:id/panel/test', auth, adminOnly, async (req, res) => {
  const p = db.products.find(x => x.id === req.params.id);
  if (!p || !p.panel) return res.status(400).json({ error: 'Pengaturan panel belum diisi' });
  try {
    await pteroApp(p.panel, 'GET', '/api/application/locations');
  } catch (e) {
    return res.status(502).json({ error: 'Application API gagal: ' + e.message });
  }
  let client = 'tidak diisi';
  if (p.panel.apikey) {
    try { await pteroCall(p.panel.domain, dec(p.panel.apikey), 'GET', '/api/client/account'); client = 'tersambung'; }
    catch (e) { client = 'gagal (' + e.message + ')'; }
  }
  res.json({ ok: true, message: `Application API tersambung. Client API: ${client}` });
});

app.delete('/api/admin/products/:id', auth, adminOnly, (req, res) => {
  db.products = db.products.filter(p => p.id !== req.params.id);
  saveDb();
  res.json({ ok: true });
});

/* ---------- Admin: verifikasi topup manual (QRIS / e-wallet) ---------- */
app.get('/api/admin/topups', auth, adminOnly, (req, res) => {
  const list = db.topups.filter(t => t.manual).slice().reverse().map(t => ({
    ...t,
    methodLabel: methodLabel(t.method),
    name: (db.users[t.username] || {}).name || t.username
  }));
  res.json({ topups: list });
});

function adminManualTopup(req, res) {
  const t = db.topups.find(x => x.externalId === req.params.id && x.manual);
  if (!t) { res.status(404).json({ error: 'Top up tidak ditemukan' }); return null; }
  if (!['pending', 'verifying'].includes(t.status)) { res.status(400).json({ error: 'Top up ini sudah diproses' }); return null; }
  return t;
}
app.post('/api/admin/topups/:id/approve', auth, adminOnly, (req, res) => {
  const t = adminManualTopup(req, res);
  if (!t) return;
  creditTopup(t);
  res.json({ ok: true });
});
app.post('/api/admin/topups/:id/reject', auth, adminOnly, (req, res) => {
  const t = adminManualTopup(req, res);
  if (!t) return;
  t.status = 'failed';
  t.rejectedAt = new Date().toISOString();
  saveDb();
  res.json({ ok: true });
});

/* ---------- Admin: pesanan & pengiriman manual (akun premium) ---------- */
app.get('/api/admin/transactions', auth, adminOnly, (req, res) => {
  res.json({ transactions: db.transactions.slice().reverse().map(({ panelPass, ...t }) => t) });
});

function adminOrder(req, res) {
  const t = db.transactions.find(x => x.id === req.params.id && x.manual);
  if (!t) { res.status(404).json({ error: 'Pesanan tidak ditemukan' }); return null; }
  if (t.status !== 'Verifikasi admin') { res.status(400).json({ error: 'Pesanan ini sudah diproses' }); return null; }
  return t;
}
app.post('/api/admin/transactions/:id/approve', auth, adminOnly, (req, res) => {
  const t = adminOrder(req, res);
  if (!t) return;
  if (t.type === 'panel') {
    t.status = 'Diproses';
    t.paidAt = new Date().toISOString();
    saveDb();
    queueProvision(t.id);
    return res.json({ ok: true });
  }
  /* Link ditahan saat pesanan dibuat, sekarang diberikan ke pembeli */
  t.deliveryLink = t.reservedLink || null;
  t.reservedLink = null;
  t.status = t.deliveryLink ? 'Berhasil' : 'Menunggu admin';
  t.paidAt = new Date().toISOString();
  if (t.type === 'rent' && t.rentUnit && t.rentDuration && !t.rentExpiresAt) {
    t.rentExpiresAt = rentExpiresAt(t.rentUnit, t.rentDuration);
  }
  saveDb();
  const delivered = !!t.deliveryLink;
  notifyChannel(
    `<b>TRANSAKSI SUKSES</b>\n` +
    `Store: ${esc(STORE_NAME)}\n` +
    `Produk: ${esc(t.name)}\n` +
    `Metode: ${esc(methodLabel(t.method))}\n` +
    `Harga: ${rp(t.price)}\n` +
    `Status: ${delivered ? 'Terkirim otomatis' : 'Menunggu pengiriman admin'}\n` +
    `ID: ${esc(t.id)}`
  );
  if (!delivered) {
    notifyOwner(
      `<b>PESANAN SUDAH DIBAYAR</b>\n` +
      `Produk: ${esc(t.name)}\n` +
      `ID: ${esc(t.id)}\n` +
      `Kirim akun ke pembeli lewat menu Pesanan Menunggu Pengiriman di Dashboard.`
    );
  }
  res.json({ ok: true });
});
app.post('/api/admin/transactions/:id/provision', auth, adminOnly, (req, res) => {
  const t = db.transactions.find(x => x.id === req.params.id);
  if (!t || t.type !== 'panel') return res.status(404).json({ error: 'Pesanan panel tidak ditemukan' });
  if (t.status !== 'Menunggu admin' || !t.panelPass) return res.status(400).json({ error: 'Pesanan ini tidak bisa dibuat ulang' });
  t.status = 'Diproses';
  saveDb();
  queueProvision(t.id);
  res.json({ ok: true });
});
app.post('/api/admin/transactions/:id/reject', auth, adminOnly, (req, res) => {
  const t = adminOrder(req, res);
  if (!t) return;
  releaseOrder(t, 'Ditolak');
  res.json({ ok: true });
});

app.post('/api/admin/transactions/:id/deliver', auth, adminOnly, (req, res) => {
  const trx = db.transactions.find(t => t.id === req.params.id);
  if (!trx) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
  trx.deliveryText = String(req.body.deliveryText || '').trim() || null;
  const link = String(req.body.deliveryLink || '').trim();
  if (link && !LINK_RE.test(link)) return res.status(400).json({ error: 'Link harus diawali http:// atau https://' });
  trx.deliveryLink = link || trx.deliveryLink;
  trx.status = 'Berhasil';
  if (trx.type === 'rent' && trx.rentUnit && trx.rentDuration && !trx.rentExpiresAt) {
    trx.rentExpiresAt = rentExpiresAt(trx.rentUnit, trx.rentDuration);
  }
  saveDb();
  res.json({ transaction: trx });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));

/* Alamat LAN supaya server bisa dibuka dari HP di Wi-Fi yang sama */
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && !i.internal && (i.family === 'IPv4' || i.family === 4))
    .map(i => i.address);
}

app.listen(PORT, () => {
  console.log(`${STORE_NAME} berjalan di http://localhost:${PORT}`);
  for (const ip of lanAddresses()) console.log(`Buka dari HP (Wi-Fi yang sama): http://${ip}:${PORT}`);
});
