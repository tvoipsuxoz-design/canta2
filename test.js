'use strict';
// Мини-тест API: запускает сервер на временной базе и проходит основной сценарий.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const PORT = 3999;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'santa-'));
const srv = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT, DATA_DIR: dir }, stdio: 'ignore' });

const call = async (p, { method = 'GET', body, token } = {}) => {
  const r = await fetch(`http://localhost:${PORT}/api${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json() };
};

const phones = { Anna: '12', Boris: '13', Clara: '14', Dan: '15' };
const user = (n, over = {}) => ({
  name: n, login: n.toLowerCase(), password: 'secret123', email: `${n.toLowerCase()}@gmail.com`,
  phone: `+7 (912) 345-67-${phones[n] || '99'}`, profile: { colors: ['Красный'], hobbies: 'лыжи' }, ...over,
});

(async () => {
  await new Promise((r) => setTimeout(r, 700));
  const reg = (n, over) => call('/register', { method: 'POST', body: user(n, over) });

  // ── Проверки регистрации
  assert.strictEqual((await reg('Weak', { password: '1234567' })).status, 400, 'пароль короче 8');
  assert.strictEqual((await reg('Long', { password: '12345678901234567' })).status, 400, 'пароль длиннее 16');
  assert.strictEqual((await reg('Mail', { email: 'not-an-email' })).status, 400, 'почта без @');
  assert.strictEqual((await reg('Mail', { email: 'a@@gmail.com' })).status, 400, 'кривая почта');
  assert.strictEqual((await reg('Phone', { phone: '+7 (123) 456-78-90' })).status, 400, 'выдуманный код телефона');
  assert.strictEqual((await reg('Phone', { phone: '+7 (999) 999-99-99' })).status, 400, 'одинаковые цифры');
  assert.strictEqual((await reg('Phone', { phone: '12345' })).status, 400, 'короткий телефон');

  const santa = (await reg('Anna')).data;
  assert.ok(santa.token, 'регистрация проходит');
  assert.strictEqual(santa.me.phone.length, 12, 'телефон хранится как +7XXXXXXXXXX');
  assert.strictEqual((await reg('Anna')).status, 409, 'логин занят');
  assert.strictEqual((await reg('Annb', { email: 'anna@gmail.com' })).status, 409, 'почта занята');
  assert.strictEqual((await reg('Annc', { phone: santa.me.phone })).status, 409, 'телефон занят');

  const b = (await reg('Boris')).data;
  const c = (await reg('Clara')).data;

  // ── Вход по логину, почте и телефону
  const byEmail = await call('/login', { method: 'POST', body: { login: 'ANNA@gmail.com', password: 'secret123' } });
  assert.strictEqual(byEmail.status, 200, 'вход по почте');
  const byPhone = await call('/login', { method: 'POST', body: { login: santa.me.phone, password: 'secret123' } });
  assert.strictEqual(byPhone.status, 200, 'вход по телефону');

  // ── Блокировка: 3 неверные попытки → блокировка на час
  const bad = () => call('/login', { method: 'POST', body: { login: 'boris', password: 'wrong-password' } });
  const f1 = await bad();
  assert.strictEqual(f1.status, 401);
  assert.strictEqual(f1.data.error, 'Неправильный логин или пароль, повторите попытку!');
  assert.strictEqual(f1.data.attemptsLeft, 2);
  const f2 = await call('/login', { method: 'POST', body: { login: 'boris@gmail.com', password: 'wrong-password' } });
  assert.strictEqual(f2.data.attemptsLeft, 1, 'счётчик общий для логина и почты');
  const f3 = await bad();
  assert.strictEqual(f3.status, 423);
  assert.strictEqual(f3.data.attemptsLeft, 0);
  assert.ok(f3.data.blockedUntil - Date.now() > 59 * 60 * 1000, 'блокировка на час');
  const locked = await call('/login', { method: 'POST', body: { login: 'boris', password: 'secret123' } });
  assert.strictEqual(locked.status, 423, 'верный пароль не пускает во время блокировки');

  // несуществующий аккаунт ведёт себя так же
  const ghost = await call('/login', { method: 'POST', body: { login: 'nobody', password: 'whatever123' } });
  assert.strictEqual(ghost.status, 401);
  assert.strictEqual(ghost.data.attemptsLeft, 2);

  // успешный вход сбрасывает счётчик
  await call('/login', { method: 'POST', body: { login: 'clara', password: 'nope-nope' } });
  assert.strictEqual((await call('/login', { method: 'POST', body: { login: 'clara', password: 'secret123' } })).status, 200);
  assert.strictEqual((await call('/login', { method: 'POST', body: { login: 'clara', password: 'nope-nope' } })).data.attemptsLeft, 2);

  // ── Обмен подарками: магия и контакты открываются при каждом отклике
  const o = await call('/offers', { method: 'POST', token: santa.token, body: { gifts: 2, budget: 1000, text: 'Привет' } });
  assert.strictEqual(o.status, 201);
  const id = o.data.offer.id;

  assert.strictEqual((await call(`/offers/${id}/respond`, { method: 'POST', token: santa.token })).status, 400, 'нельзя на своё');
  const r1 = await call(`/offers/${id}/respond`, { method: 'POST', token: b.token });
  assert.strictEqual(r1.data.matched, true, 'обмен сразу после первого отклика');
  assert.strictEqual((await call(`/offers/${id}/respond`, { method: 'POST', token: b.token })).status, 409, 'повторно нельзя');

  let sm = (await call('/matches', { token: santa.token })).data;
  assert.strictEqual(sm.done.length, 1, 'у Санты уже есть обмен');
  assert.strictEqual(sm.done[0].partners[0].email, 'boris@gmail.com');
  assert.ok(sm.done[0].partners[0].phone.startsWith('+7'));
  assert.strictEqual(sm.done[0].partners[0].profile.hobbies, 'лыжи', 'Санта видит анкету получателя');
  assert.strictEqual(sm.pending.length, 1, 'объявление ещё ждёт отклики');
  assert.strictEqual(sm.pending[0].canWithdraw, false, 'с откликами снять нельзя');

  let bm = (await call('/matches', { token: b.token })).data;
  assert.deepStrictEqual(bm.done[0].partners.map((p) => p.email), ['anna@gmail.com'], 'получатель видит контакты Санты');
  assert.strictEqual(bm.done[0].seen, false);

  // Отметка «магия показана» — только у участников обмена
  const matchId = bm.done[0].matchId;
  assert.strictEqual((await call(`/matches/${matchId}/seen`, { method: 'POST', token: c.token })).status, 403, 'чужой обмен');
  assert.strictEqual((await call(`/matches/${matchId}/seen`, { method: 'POST', token: b.token })).status, 200);
  assert.strictEqual((await call('/matches', { token: b.token })).data.done[0].seen, true);
  assert.strictEqual((await call('/matches', { token: santa.token })).data.done[0].seen, false, 'у Санты отметка своя');

  // Второй отклик — отдельный обмен; первый получатель не видит второго
  const r2 = await call(`/offers/${id}/respond`, { method: 'POST', token: c.token });
  assert.strictEqual(r2.data.matched, true);
  sm = (await call('/matches', { token: santa.token })).data;
  assert.strictEqual(sm.done.length, 2);
  assert.strictEqual(sm.pending.length, 0, 'все подарки разобраны');
  assert.deepStrictEqual((await call('/matches', { token: c.token })).data.done[0].partners.map((p) => p.email), ['anna@gmail.com']);
  bm = (await call('/matches', { token: b.token })).data;
  assert.strictEqual(bm.done.length, 1);
  assert.ok(!JSON.stringify(bm).includes('clara@gmail.com'), 'получатели не видят друг друга');

  // Объявление закрыто, отзывать нельзя
  const d = (await reg('Dan')).data;
  assert.strictEqual((await call(`/offers/${id}/respond`, { method: 'POST', token: d.token })).status, 409, 'все подарки разобраны');
  assert.strictEqual((await call(`/offers/${id}/respond`, { method: 'DELETE', token: b.token })).status, 409, 'отозвать отклик нельзя');
  assert.strictEqual((await call(`/offers/${id}`, { method: 'DELETE', token: santa.token })).status, 409, 'снять объявление с откликами нельзя');

  // Пустое объявление можно снять
  const empty = (await call('/offers', { method: 'POST', token: santa.token, body: { gifts: 1, budget: 500 } })).data.offer.id;
  assert.strictEqual((await call(`/offers/${empty}`, { method: 'DELETE', token: santa.token })).status, 200);

  const feed = (await call('/offers', { token: d.token })).data.offers[0];
  assert.ok(!JSON.stringify(feed).includes('anna@gmail.com'), 'контакт не должен попадать в ленту');

  console.log('Все проверки пройдены');
})().catch((e) => { console.error('Тест упал:', e.message); process.exitCode = 1; }).finally(() => srv.kill());
