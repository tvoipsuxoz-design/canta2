'use strict';

/**
 * Тайный Санта — сервер без внешних зависимостей (только встроенные модули Node.js 18+).
 * Хранилище: один JSON-файл (data/db.json). Подходит для небольших компаний и друзей.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_TTL = 30 * 24 * 60 * 60 * 1000; // 30 дней
const MAX_BODY = 100 * 1024;

const PASSWORD_MIN = 8;
const PASSWORD_MAX = 16;
const MAX_ATTEMPTS = 3; // неверных попыток входа до блокировки
const LOCK_MS = 60 * 60 * 1000; // блокировка на 1 час

/* ───────────── База данных ───────────── */

let db = { users: [], offers: [], sessions: {}, lockouts: {} };

function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) return;
  try {
    db = Object.assign(db, JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (err) {
    console.error('Не удалось прочитать базу данных:', err.message);
    process.exit(1);
  }
}

function saveDb() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

/* ───────────── Утилиты ───────────── */

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const clean = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/\r/g, '').trim().slice(0, max) : '');

function cleanProfile(p) {
  p = p && typeof p === 'object' ? p : {};
  return {
    colors: Array.isArray(p.colors) ? p.colors.map((c) => clean(c, 30)).filter(Boolean).slice(0, 12) : [],
    hobbies: clean(p.hobbies, 300),
    occupation: clean(p.occupation, 200),
    character: clean(p.character, 300),
    about: cleanText(p.about, 1000),
    avoid: clean(p.avoid, 300),
  };
}

/* ───── Проверка почты и телефона ───── */

// Популярные почтовые сервисы принимаем сразу, для остальных доменов проверяем MX-записи в DNS.
const TRUSTED_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'mail.ru', 'bk.ru', 'inbox.ru', 'list.ru', 'internet.ru',
  'yandex.ru', 'yandex.com', 'yandex.by', 'yandex.kz', 'ya.ru', 'rambler.ru', 'outlook.com',
  'hotmail.com', 'live.com', 'icloud.com', 'me.com', 'yahoo.com', 'proton.me', 'protonmail.com',
  'vk.com', 'tutanota.com', 'gmx.com', 'aol.com',
]);

const EMAIL_RE = /^[a-z0-9](?:[a-z0-9._%+-]{0,62}[a-z0-9])?@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})$/;

async function validateEmail(raw) {
  const email = clean(raw, 100).toLowerCase();
  const m = EMAIL_RE.exec(email);
  if (!m || email.includes('..')) throw new HttpError(400, 'Укажите настоящую почту, например name@gmail.com');
  const domain = m[1];
  if (!TRUSTED_MAIL.has(domain)) {
    try {
      const mx = await Promise.race([
        dns.resolveMx(domain),
        new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 3000)),
      ]);
      if (!mx.length) throw Object.assign(new Error('no mx'), { code: 'ENODATA' });
    } catch (err) {
      if (err.code === 'ENOTFOUND' || err.code === 'ENODATA') {
        // Домен без MX может принимать почту на A-запись
        const hasA = await dns.resolve4(domain).then((a) => a.length > 0).catch(() => false);
        if (!hasA) throw new HttpError(400, `Почтовый домен «${domain}» не найден. Проверьте адрес`);
      }
      // Другие ошибки (нет сети, таймаут) не считаем виной пользователя
    }
  }
  return email;
}

// Принимает +7XXXXXXXXXX (допустимы пробелы, скобки, дефисы; также 7… и 8…), возвращает +7XXXXXXXXXX
function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^[+\d\s().-]+$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length !== 11 || (digits[0] !== '7' && digits[0] !== '8')) return null;
  const rest = digits.slice(1);
  if (!/^[3489]\d{9}$/.test(rest) || /^(\d)\1{9}$/.test(rest)) return null;
  return '+7' + rest;
}

function validatePhone(raw) {
  const phone = normalizePhone(raw);
  if (!phone) throw new HttpError(400, 'Укажите настоящий телефон в формате +7 (900) 123-45-67');
  return phone;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new HttpError(400, `Пароль должен быть от ${PASSWORD_MIN} до ${PASSWORD_MAX} символов`);
  }
}

/* ───── Пароли и сессии ───── */

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

function checkPassword(password, stored) {
  const [saltHex, hashHex] = String(stored).split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const DUMMY_HASH = hashPassword('dummy-password');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions[sha256(token)] = { userId, createdAt: Date.now() };
  return token;
}

function authenticate(req) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) throw new HttpError(401, 'Нужно войти в аккаунт');
  const session = db.sessions[sha256(token)];
  if (!session || Date.now() - session.createdAt > SESSION_TTL) {
    throw new HttpError(401, 'Сессия истекла — войдите снова');
  }
  const user = db.users.find((u) => u.id === session.userId);
  if (!user) throw new HttpError(401, 'Пользователь не найден');
  return user;
}

/* ───── Вход: поиск пользователя и блокировка после 3 неверных попыток ───── */

function findUserByIdentifier(ident) {
  if (ident.includes('@')) return db.users.find((u) => u.email === ident);
  const byLogin = db.users.find((u) => u.login === ident);
  if (byLogin) return byLogin;
  const phone = normalizePhone(ident);
  return phone ? db.users.find((u) => u.phone === phone) : undefined;
}

// Счётчик общий для логина, почты и телефона одного аккаунта; для несуществующих
// аккаунтов ведётся так же, чтобы нельзя было узнать, зарегистрирован ли человек.
const lockKey = (user, ident) => (user ? 'u:' + user.id : 'x:' + sha256(ident).slice(0, 32));

function getLock(key) {
  const rec = db.lockouts[key];
  if (!rec) return null;
  const now = Date.now();
  if (rec.lockedUntil ? rec.lockedUntil <= now : now - rec.lastAt > LOCK_MS) {
    delete db.lockouts[key];
    return null;
  }
  return rec;
}

function pruneLockouts() {
  for (const key of Object.keys(db.lockouts)) getLock(key);
}

function lockedError(until) {
  const minutes = Math.max(1, Math.ceil((until - Date.now()) / 60000));
  return new HttpError(423, `Вход заблокирован на 1 час из-за неверных попыток. Попробуйте снова через ${minutes} мин.`, {
    attemptsLeft: 0,
    blockedUntil: until,
  });
}

// Простое ограничение частоты запросов с одного IP
const attempts = new Map();
function rateLimit(req) {
  const ip = req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now > rec.reset) {
    attempts.set(ip, { count: 1, reset: now + 10 * 60 * 1000 });
    return;
  }
  rec.count += 1;
  if (rec.count > 60) throw new HttpError(429, 'Слишком много запросов. Попробуйте через несколько минут');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

/* ───────────── Представления данных ───────────── */

const userById = (id) => db.users.find((u) => u.id === id);

const meView = (u) => ({
  id: u.id, name: u.name, login: u.login, email: u.email || '', phone: u.phone || '', contact: u.contact || '', profile: u.profile,
});

const contactView = (u) => ({ name: u.name, phone: u.phone || '', email: u.email || '', contact: u.contact || '' });

function offerView(o, me) {
  const author = userById(o.authorId);
  return {
    id: o.id,
    gifts: o.gifts,
    budget: o.budget,
    text: o.text,
    createdAt: o.createdAt,
    taken: o.responders.length,
    filled: Boolean(o.filledAt),
    mine: o.authorId === me.id,
    responded: o.responders.some((r) => r.userId === me.id),
    author: { id: author.id, name: author.name, profile: author.profile },
  };
}

// Ключ обмена: у каждого отклика свой id (у старых записей — составной ключ)
const respKey = (o, r) => r.id || `${o.id}:${r.userId}`;
const isSeen = (o, r, userId) => Boolean((r.seen && r.seen[userId]) || (o.seen && o.seen[userId]));

// Каждый отклик — это отдельный обмен между автором объявления (Сантой) и откликнувшимся.
// Контакты открываются сразу обеим сторонам, но только им двоим.
function matchesFor(me) {
  const done = [];
  const pending = [];
  for (const o of db.offers) {
    const base = { offerId: o.id, gifts: o.gifts, budget: o.budget, text: o.text, taken: o.responders.length };

    if (o.authorId === me.id) {
      for (const r of o.responders) {
        const u = userById(r.userId);
        if (!u) continue;
        done.push({
          ...base, matchId: respKey(o, r), role: 'giver', at: r.at, seen: isSeen(o, r, me.id),
          partners: [{ ...contactView(u), profile: u.profile }],
        });
      }
      if (!o.filledAt) pending.push({ ...base, role: 'giver', canWithdraw: o.responders.length === 0 });
      continue;
    }

    const mine = o.responders.find((r) => r.userId === me.id);
    const author = userById(o.authorId);
    if (mine && author) {
      done.push({
        ...base, matchId: respKey(o, mine), role: 'recipient', at: mine.at, seen: isSeen(o, mine, me.id),
        partners: [contactView(author)],
      });
    }
  }
  done.sort((x, y) => y.at - x.at);
  return { done, pending };
}

/* ───────────── API ───────────── */

async function handleApi(req, res, pathname) {
  const method = req.method;

  if (method === 'POST' && pathname === '/api/register') {
    rateLimit(req);
    const b = await readBody(req);
    const name = clean(b.name, 40);
    const login = clean(b.login, 30).toLowerCase();

    if (name.length < 2) throw new HttpError(400, 'Укажите имя (не короче 2 символов)');
    if (!/^[a-z0-9_.-]{3,30}$/.test(login)) {
      throw new HttpError(400, 'Логин: 3–30 символов, латиница, цифры и знаки _ . -');
    }
    const email = await validateEmail(b.email);
    const phone = validatePhone(b.phone);
    validatePassword(b.password);

    if (db.users.some((u) => u.login === login)) throw new HttpError(409, 'Такой логин уже занят');
    if (db.users.some((u) => u.email === email)) throw new HttpError(409, 'Эта почта уже зарегистрирована');
    if (db.users.some((u) => u.phone === phone)) throw new HttpError(409, 'Этот телефон уже зарегистрирован');

    const user = {
      id: crypto.randomUUID(),
      name,
      login,
      email,
      phone,
      passwordHash: hashPassword(b.password),
      profile: cleanProfile(b.profile),
      createdAt: Date.now(),
    };
    db.users.push(user);
    const token = createSession(user.id);
    saveDb();
    return send(res, 201, { token, me: meView(user) });
  }

  if (method === 'POST' && pathname === '/api/login') {
    rateLimit(req);
    const b = await readBody(req);
    const ident = clean(b.login, 100).toLowerCase();
    const user = findUserByIdentifier(ident);
    const key = lockKey(user, ident);

    let rec = getLock(key);
    if (rec && rec.lockedUntil) throw lockedError(rec.lockedUntil);

    const password = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
    const ok = user ? checkPassword(password, user.passwordHash) : (checkPassword(password, DUMMY_HASH), false);

    if (!ok) {
      pruneLockouts();
      const now = Date.now();
      rec = rec || { fails: 0, lastAt: now };
      rec.fails += 1;
      rec.lastAt = now;
      if (rec.fails >= MAX_ATTEMPTS) rec.lockedUntil = now + LOCK_MS;
      db.lockouts[key] = rec;
      saveDb();
      if (rec.lockedUntil) throw lockedError(rec.lockedUntil);
      throw new HttpError(401, 'Неправильный логин или пароль, повторите попытку!', { attemptsLeft: MAX_ATTEMPTS - rec.fails });
    }

    delete db.lockouts[key];
    const token = createSession(user.id);
    saveDb();
    return send(res, 200, { token, me: meView(user) });
  }

  // Всё ниже — только для вошедших
  const me = authenticate(req);

  if (method === 'GET' && pathname === '/api/me') return send(res, 200, { me: meView(me) });

  if (method === 'PUT' && pathname === '/api/me') {
    const b = await readBody(req);
    const name = clean(b.name, 40);
    if (name.length < 2) throw new HttpError(400, 'Укажите имя (не короче 2 символов)');
    const email = await validateEmail(b.email);
    const phone = validatePhone(b.phone);
    if (db.users.some((u) => u.id !== me.id && u.email === email)) throw new HttpError(409, 'Эта почта уже зарегистрирована');
    if (db.users.some((u) => u.id !== me.id && u.phone === phone)) throw new HttpError(409, 'Этот телефон уже зарегистрирован');
    me.name = name;
    me.email = email;
    me.phone = phone;
    me.profile = cleanProfile(b.profile);
    saveDb();
    return send(res, 200, { me: meView(me) });
  }

  if (method === 'POST' && pathname === '/api/logout') {
    const token = (req.headers.authorization || '').slice(7);
    delete db.sessions[sha256(token)];
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (method === 'GET' && pathname === '/api/offers') {
    const list = db.offers
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 300)
      .map((o) => offerView(o, me));
    return send(res, 200, { offers: list });
  }

  if (method === 'POST' && pathname === '/api/offers') {
    const b = await readBody(req);
    const gifts = Number(b.gifts);
    const budget = Number(b.budget);
    if (!Number.isInteger(gifts) || gifts < 1 || gifts > 20) throw new HttpError(400, 'Количество подарков — от 1 до 20');
    if (!Number.isInteger(budget) || budget < 1 || budget > 1000000) throw new HttpError(400, 'Укажите сумму одного подарка в рублях');
    const offer = {
      id: crypto.randomUUID(),
      authorId: me.id,
      gifts,
      budget,
      text: cleanText(b.text, 500),
      createdAt: Date.now(),
      responders: [],
      filledAt: null,
      seen: {},
    };
    db.offers.push(offer);
    saveDb();
    return send(res, 201, { offer: offerView(offer, me) });
  }

  let m = pathname.match(/^\/api\/offers\/([\w-]+)(\/respond)?$/);
  if (m) {
    const offer = db.offers.find((o) => o.id === m[1]);
    if (!offer) throw new HttpError(404, 'Предложение не найдено');

    if (m[2] && method === 'POST') {
      if (offer.authorId === me.id) throw new HttpError(400, 'На своё объявление откликнуться нельзя');
      if (offer.filledAt) throw new HttpError(409, 'Все подарки в этом объявлении уже разобраны');
      if (offer.responders.some((r) => r.userId === me.id)) throw new HttpError(409, 'Вы уже откликнулись на это объявление');
      offer.responders.push({ id: crypto.randomUUID(), userId: me.id, at: Date.now(), seen: {} });
      if (offer.responders.length >= offer.gifts) offer.filledAt = Date.now();
      saveDb();
      // Обмен состоялся сразу: Санта и откликнувшийся видят магию и контакты друг друга
      return send(res, 200, { offer: offerView(offer, me), matched: true });
    }

    if (m[2] && method === 'DELETE') {
      throw new HttpError(409, 'Контакты уже открыты, отозвать отклик нельзя');
    }

    if (!m[2] && method === 'DELETE') {
      if (offer.authorId !== me.id) throw new HttpError(403, 'Можно снять только своё объявление');
      if (offer.responders.length) throw new HttpError(409, 'На объявление уже откликнулись, снять его нельзя');
      db.offers = db.offers.filter((o) => o.id !== offer.id);
      saveDb();
      return send(res, 200, { ok: true });
    }
  }

  if (method === 'GET' && pathname === '/api/matches') return send(res, 200, matchesFor(me));

  m = pathname.match(/^\/api\/matches\/([\w:-]+)\/seen$/);
  if (m && method === 'POST') {
    for (const o of db.offers) {
      for (const r of o.responders) {
        if (respKey(o, r) !== m[1]) continue;
        if (o.authorId !== me.id && r.userId !== me.id) throw new HttpError(403, 'Это не ваш обмен');
        r.seen = r.seen || {};
        r.seen[me.id] = true;
        saveDb();
        return send(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, 'Обмен не найден');
  }

  throw new HttpError(404, 'Не найдено');
}

/* ───────────── Статические файлы ───────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Не найдено');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
}

/* ───────────── Запуск ───────────── */

loadDb();

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
      "font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
  );

  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, pathname);
    } else {
      res.writeHead(405).end();
    }
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message, ...(err.extra || {}) });
    console.error(err);
    send(res, 500, { error: 'Внутренняя ошибка сервера' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Тайный Санта запущен: http://localhost:${PORT}`);
});
