(() => {
  'use strict';

  /* ───────────── Вспомогательное ───────────── */

  const $ = (sel, root = document) => root.querySelector(sel);
  const reduceMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const NS = 'http://www.w3.org/2000/svg';

  // Создание DOM без innerHTML — весь пользовательский текст вставляется как текст (защита от XSS).
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    let value;
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'value') value = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    const add = (kid) => {
      if (kid == null || kid === false) return;
      if (Array.isArray(kid)) kid.forEach(add);
      else el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    };
    kids.forEach(add);
    if (value !== undefined) el.value = value;
    return el;
  }

  function svg(tag, attrs) {
    const el = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    return el;
  }

  function plural(n, forms) {
    const a = Math.abs(n) % 100;
    const b = a % 10;
    if (a > 10 && a < 20) return forms[2];
    if (b > 1 && b < 5) return forms[1];
    if (b === 1) return forms[0];
    return forms[2];
  }
  const giftsWord = (n) => `${n} ${plural(n, ['подарок', 'подарка', 'подарков'])}`;
  const money = (n) => new Intl.NumberFormat('ru-RU').format(n) + ' ₽';
  const offerMain = (gifts, budget) => `${giftsWord(gifts)} по ${money(budget)}`;
  const OFFER_LEAD = 'Готов(а) сделать';
  const offerTitle = (gifts, budget) => `${OFFER_LEAD} ${offerMain(gifts, budget)}`;

  function hashStr(s) {
    let x = 0;
    for (const ch of String(s)) x = (x * 31 + ch.charCodeAt(0)) | 0;
    return Math.abs(x);
  }

  // Телефон: +7 (900) 123-45-67
  function formatPhoneInput(raw) {
    let d = String(raw).replace(/\D/g, '');
    if (d.startsWith('7') || d.startsWith('8')) d = d.slice(1);
    d = d.slice(0, 10);
    let out = '+7';
    if (d.length) out += ' (' + d.slice(0, 3);
    if (d.length >= 3) out += ')';
    if (d.length > 3) out += ' ' + d.slice(3, 6);
    if (d.length > 6) out += '-' + d.slice(6, 8);
    if (d.length > 8) out += '-' + d.slice(8, 10);
    return out;
  }
  const fmtPhone = (p) => (/^\+7\d{10}$/.test(p) ? `+7 ${p.slice(2, 5)} ${p.slice(5, 8)}-${p.slice(8, 10)}-${p.slice(10)}` : p);

  const COLORS = [
    ['Красный', '#c4243b'], ['Бордовый', '#7a1530'], ['Оранжевый', '#f59a2b'], ['Золотой', '#e3b94a'],
    ['Жёлтый', '#f7e04a'], ['Зелёный', '#2f9e5b'], ['Бирюзовый', '#27a7a0'], ['Голубой', '#6cc3ea'],
    ['Синий', '#2f5fc4'], ['Фиолетовый', '#7b4bb7'], ['Розовый', '#ec7fb0'], ['Белый', '#f5f5f5'],
    ['Серебряный', '#b9c0c7'], ['Серый', '#7d868c'], ['Чёрный', '#1c1c1c'], ['Коричневый', '#7a5232'],
  ];
  const colorHex = Object.fromEntries(COLORS);

  const toastBox = $('#toasts');
  function toast(text, bad) {
    const el = h('div', { class: 'toast' + (bad ? ' bad' : ''), text });
    toastBox.append(el);
    setTimeout(() => el.remove(), 4200);
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Скопировано');
    } catch {
      toast('Не удалось скопировать — выделите текст вручную', true);
    }
  }

  /* ───────────── Состояние и API ───────────── */

  const state = {
    token: localStorage.getItem('santa_token'),
    me: null,
    offers: [],
    matches: { done: [], pending: [] },
    tab: 'feed',
    filter: 'free',
    authMode: 'login',
    magicOpen: false,
    timer: null,
  };

  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    const res = await fetch('/api' + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = {};
    try { data = await res.json(); } catch { /* пустой ответ */ }
    if (!res.ok) {
      if (res.status === 401 && state.token) endSession();
      const err = new Error(data.error || 'Что-то пошло не так');
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function endSession() {
    state.token = null;
    state.me = null;
    localStorage.removeItem('santa_token');
    clearInterval(state.timer);
    renderAuth();
  }

  async function logout() {
    try { await api('/logout', { method: 'POST' }); } catch { /* ничего */ }
    endSession();
  }

  function startSession(data) {
    state.token = data.token;
    state.me = data.me;
    state.tab = 'feed';
    localStorage.setItem('santa_token', data.token);
    boot();
  }

  /* ───────────── Снег, значки, конфетти ───────────── */

  function flake(size, cls) {
    const el = svg('svg', { class: cls || null, viewBox: '-50 -50 100 100', width: size, height: size, 'aria-hidden': 'true' });
    for (let k = 0; k < 6; k++) {
      el.append(svg('path', {
        d: 'M0 0V-44M0 -26L-11 -37M0 -26L11 -37',
        stroke: 'currentColor', 'stroke-width': 6, 'stroke-linecap': 'round', fill: 'none', transform: `rotate(${k * 60})`,
      }));
    }
    return el;
  }

  function chevron(up) {
    const el = svg('svg', { viewBox: '0 0 24 24', width: 20, height: 20, 'aria-hidden': 'true' });
    el.append(svg('path', { d: up ? 'M6 14l6-6 6 6' : 'M6 10l6 6 6-6', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', fill: 'none' }));
    return el;
  }

  function startSnow() {
    const canvas = $('#snow');
    const ctx = canvas.getContext('2d');
    let w, ht, flakes;
    const make = (anywhere) => ({
      x: Math.random() * w,
      y: anywhere ? Math.random() * ht : -6,
      r: Math.random() * 2.3 + 0.7,
      s: Math.random() * 0.8 + 0.35,
      a: Math.random() * Math.PI * 2,
    });
    function resize() {
      w = canvas.width = window.innerWidth;
      ht = canvas.height = window.innerHeight;
      flakes = Array.from({ length: Math.min(Math.round((w * ht) / 14000), 150) }, () => make(true));
    }
    function tick() {
      ctx.clearRect(0, 0, w, ht);
      ctx.fillStyle = 'rgba(255,255,255,0.8)';
      for (const f of flakes) {
        f.a += 0.012;
        f.y += f.s;
        f.x += Math.sin(f.a) * 0.4;
        if (f.y > ht + 6) Object.assign(f, make(false));
        ctx.beginPath();
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
      if (!reduceMotion()) requestAnimationFrame(tick);
    }
    resize();
    window.addEventListener('resize', resize);
    tick();
  }

  function confetti(canvas, duration = 4200) {
    const ctx = canvas.getContext('2d');
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    const colors = ['#f9d3f1', '#ff7ac8', '#8f5cff', '#ffffff', '#ffd86b'];
    const cx = canvas.width / 2;
    const cy = canvas.height * 0.3;
    const parts = Array.from({ length: 190 }, () => {
      const a = Math.random() * Math.PI * 2;
      const v = 5 + Math.random() * 11;
      return {
        x: cx, y: cy, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 6,
        w: 6 + Math.random() * 7, h: 4 + Math.random() * 6,
        rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4,
        c: colors[Math.floor(Math.random() * colors.length)],
      };
    });
    const t0 = performance.now();
    (function frame(t) {
      const e = t - t0;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const p of parts) {
        p.vy += 0.25; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.rot += p.vr;
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - e / duration);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.c;
        ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        ctx.restore();
      }
      if (e < duration) requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, canvas.width, canvas.height);
    })(t0);
  }

  /* ───────────── Поля форм ───────────── */

  function field(label, control, hint) {
    return h('label', { class: 'field' }, h('span', { text: label }), control, hint ? h('small', { text: hint }) : null);
  }

  function passwordField(label, { autocomplete, limit, hint }) {
    const input = h('input', { type: 'password', autocomplete, required: true, minlength: limit ? 8 : null, maxlength: limit ? 16 : null });
    const toggle = h('button', {
      type: 'button', class: 'pw-toggle', text: 'показать',
      onclick: () => {
        const hidden = input.type === 'password';
        input.type = hidden ? 'text' : 'password';
        toggle.textContent = hidden ? 'скрыть' : 'показать';
      },
    });
    return { input, node: field(label, h('span', { class: 'pw' }, input, toggle), hint) };
  }

  function phoneInput(value) {
    const input = h('input', { type: 'tel', autocomplete: 'tel', inputmode: 'tel', placeholder: '+7 (900) 123-45-67', maxlength: 18 });
    if (value) input.value = formatPhoneInput(value);
    input.addEventListener('input', () => { input.value = formatPhoneInput(input.value); });
    input.addEventListener('focus', () => { if (!input.value) input.value = '+7'; });
    input.addEventListener('blur', () => { if (input.value === '+7') input.value = ''; });
    return input;
  }

  function checkContacts(v) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.email.trim())) return 'Укажите настоящую почту, например name@gmail.com';
    if (!/^\+7 \(\d{3}\) \d{3}-\d{2}-\d{2}$/.test(v.phone)) return 'Телефон нужен в формате +7 (900) 123-45-67';
    return '';
  }

  function profileFields(v = {}) {
    const selected = new Set(v.colors || []);
    const chips = COLORS.map(([name, hex]) => {
      const swatch = h('span', { class: 'swatch' });
      swatch.style.background = hex;
      const btn = h('button', {
        type: 'button', class: 'chip', 'aria-pressed': selected.has(name) ? 'true' : 'false',
        onclick: () => {
          if (selected.has(name)) selected.delete(name); else selected.add(name);
          btn.setAttribute('aria-pressed', selected.has(name) ? 'true' : 'false');
        },
      }, swatch, name);
      return btn;
    });

    const hobbies = h('textarea', { rows: 2, maxlength: 300, placeholder: 'Например: вязание, настолки, бег, фэнтези', value: v.hobbies || '' });
    const occupation = h('input', { maxlength: 200, placeholder: 'Кем работаете или чем занимаетесь', value: v.occupation || '' });
    const character = h('textarea', { rows: 2, maxlength: 300, placeholder: 'Например: спокойный, люблю юмор, ценю уют', value: v.character || '' });
    const about = h('textarea', { rows: 3, maxlength: 1000, placeholder: 'Любимые сладости, мечты, коллекции — всё, что поможет с подарком', value: v.about || '' });
    const avoid = h('textarea', { rows: 2, maxlength: 300, placeholder: 'Аллергии и то, что точно не нужно дарить', value: v.avoid || '' });

    const nodes = [
      h('fieldset', null, h('legend', { text: 'Любимая цветовая гамма' }), h('div', { class: 'chips' }, chips)),
      field('Хобби и увлечения', hobbies),
      field('Деятельность', occupation),
      field('Характер', character),
      field('О себе', about),
      field('Что не дарить', avoid),
    ];
    const read = () => ({
      colors: [...selected], hobbies: hobbies.value, occupation: occupation.value,
      character: character.value, about: about.value, avoid: avoid.value,
    });
    return { nodes, read };
  }

  function profileList(p) {
    if (!p) return null;
    const rows = [];
    if (p.colors && p.colors.length) {
      rows.push(['Цвета', h('span', { class: 'mini-colors' }, p.colors.map((name) => {
        const sw = h('i', { class: 'swatch' });
        sw.style.background = colorHex[name] || '#999';
        return h('span', null, sw, name);
      }))]);
    }
    if (p.hobbies) rows.push(['Хобби', p.hobbies]);
    if (p.occupation) rows.push(['Деятельность', p.occupation]);
    if (p.character) rows.push(['Характер', p.character]);
    if (p.about) rows.push(['О себе', p.about]);
    if (p.avoid) rows.push(['Не дарить', p.avoid]);
    if (!rows.length) return h('p', { class: 'hint', text: 'Анкета пока не заполнена.' });
    return h('dl', { class: 'profile' }, rows.map(([k, v]) => [h('dt', { text: k }), h('dd', null, v)]));
  }

  /* ───────────── Общие части карточки ───────────── */

  const brand = () => h('div', { class: 'brand' }, flake(22), 'Тайный Санта');
  const footer = () => h('footer', { class: 'm-foot' }, brand(), h('span', { text: 'Контакты видны только участникам обмена' }));

  /* ───────────── Вход и регистрация ───────────── */

  function attemptsView(left) {
    const used = 3 - left;
    return [
      h('span', { class: 'dots', 'aria-hidden': 'true' }, [0, 1, 2].map((i) => h('i', { class: i < used ? 'used' : '' }))),
      h('span', { text: left > 0 ? `До блокировки осталось попыток: ${left} из 3` : 'Вход заблокирован на 1 час' }),
    ];
  }

  function renderAuth() {
    const mode = state.authMode;
    const setMode = (m) => { state.authMode = m; renderAuth(); };
    const err = h('p', { class: 'error', role: 'alert' });
    let form;

    if (mode === 'login') {
      const ident = h('input', { autocomplete: 'username', required: true, placeholder: 'логин, почта или телефон' });
      const pw = passwordField('Пароль', { autocomplete: 'current-password', limit: false });
      const attempts = h('div', { class: 'attempts', role: 'status', hidden: true });
      const submit = h('button', { class: 'btn chev big', type: 'submit', text: 'Войти' });

      const showFailure = (ex) => {
        err.textContent = ex.message;
        const d = ex.data || {};
        if (typeof d.attemptsLeft === 'number') {
          attempts.hidden = false;
          attempts.replaceChildren(...attemptsView(d.attemptsLeft));
          attempts.classList.remove('flash');
          void attempts.offsetWidth;
          attempts.classList.add('flash');
        }
        if (ex.status === 423) {
          submit.disabled = true;
          const left = d.blockedUntil ? Math.max(0, d.blockedUntil - Date.now()) : 0;
          setTimeout(() => { submit.disabled = false; }, Math.min(left, 3600000));
        }
      };

      form = h('form', {
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          try {
            startSession(await api('/login', { method: 'POST', body: { login: ident.value, password: pw.input.value } }));
          } catch (ex) { showFailure(ex); }
        },
      }, field('Логин, почта или телефон', ident), pw.node, err, attempts, submit);
    } else {
      const name = h('input', { maxlength: 40, autocomplete: 'name', required: true, placeholder: 'Как к вам обращаться' });
      const login = h('input', { maxlength: 30, autocomplete: 'username', required: true, placeholder: 'латиница и цифры' });
      const email = h('input', { type: 'email', maxlength: 100, autocomplete: 'email', required: true, placeholder: 'name@gmail.com' });
      const phone = phoneInput();
      const pw = passwordField('Пароль', { autocomplete: 'new-password', limit: true, hint: 'От 8 до 16 символов' });
      const profile = profileFields();
      form = h('form', {
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          const v = { name: name.value, login: login.value.trim(), email: email.value, phone: phone.value, password: pw.input.value };
          let problem = '';
          if (v.name.trim().length < 2) problem = 'Укажите имя';
          else if (!/^[a-zA-Z0-9_.-]{3,30}$/.test(v.login)) problem = 'Логин: 3–30 символов, латиница, цифры и знаки _ . -';
          else problem = checkContacts(v);
          if (!problem && (v.password.length < 8 || v.password.length > 16)) problem = 'Пароль должен быть от 8 до 16 символов';
          if (problem) { err.textContent = problem; return; }
          try {
            startSession(await api('/register', { method: 'POST', body: { ...v, profile: profile.read() } }));
          } catch (ex) { err.textContent = ex.message; }
        },
      },
      field('Имя', name),
      field('Логин', login),
      field('Почта', email, 'Настоящий адрес: gmail.com, mail.ru, yandex.ru и т. д.'),
      field('Телефон', phone, 'Формат +7 (900) 123-45-67'),
      pw.node,
      h('h3', { class: 'section-title', text: 'Расскажите о себе' }),
      profile.nodes, err,
      h('button', { class: 'btn chev big', type: 'submit', text: 'Создать аккаунт' }));
    }

    const rail = h('div', { class: 'rail', role: 'group', 'aria-label': 'Вход или регистрация' },
      ['login', 'register'].map((m) => h('button', {
        type: 'button', class: 'dot', 'aria-label': m === 'login' ? 'Вход' : 'Регистрация',
        title: m === 'login' ? 'Вход' : 'Регистрация', 'aria-current': mode === m ? 'true' : null,
        onclick: () => setMode(m),
      })));

    $('#app').replaceChildren(h('div', { class: 'shell auth' },
      h('section', { class: 'main theme-light hero' },
        rail,
        h('header', { class: 'm-top' }, brand()),
        h('div', { class: 'hero-body' },
          h('h1', null, h('span', { text: 'Тайный' }), h('span', { text: 'Санта' })),
          h('p', { class: 'lead', text: 'Предложите подарки незнакомым людям и получите подарок сами. Контакты откроются, только когда обмен сложится.' }),
          h('div', { class: 'cta' },
            h('button', { class: 'btn chev', type: 'button', text: mode === 'login' ? 'Создать аккаунт' : 'У меня есть аккаунт', onclick: () => setMode(mode === 'login' ? 'register' : 'login') }),
            h('button', { class: 'btn link chev', type: 'button', text: 'Как это работает', onclick: () => $('.how').scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' }) })),
          h('ol', { class: 'how' },
            h('li', { text: 'Повесьте объявление или откликнитесь на чужое. Например: «Готов сделать три подарка по 1000 ₽».' }),
            h('li', { text: 'Каждый отклик забирает один подарок. Откликов ровно столько, сколько подарков в объявлении.' }),
            h('li', { text: 'После каждого отклика вы с Сантой увидите магию, а затем контакты и анкеты.' }))),
        footer()),
      h('section', { class: 'side theme-dark' },
        flake(120, 'side-flake'),
        h('h2', { text: mode === 'login' ? 'Вход' : 'Регистрация' }),
        form)));
  }

  /* ───────────── Основной экран ───────────── */

  const TABS = [['feed', 'Объявления'], ['new', 'Новое объявление'], ['mine', 'Мои обмены'], ['profile', 'Анкета']];

  function renderApp() {
    $('#app').replaceChildren(h('div', { class: 'shell app' },
      h('div', { class: 'main app theme-light' },
        h('header', { class: 'm-top' },
          brand(),
          h('div', { class: 'who' }, h('span', { text: state.me.name }), h('button', { class: 'btn ghost small', onclick: logout, text: 'Выйти' }))),
        h('div', { class: 'm-body' },
          h('nav', { class: 'side-nav', role: 'tablist', 'aria-label': 'Разделы', id: 'tabs' }),
          h('main', { id: 'view' })),
        footer()),
      h('aside', { class: 'side theme-dark', id: 'side' })));
    updateChrome();
    renderView();
  }

  const unseenCount = () => state.matches.done.filter((m) => !m.seen).length;
  const tabIndex = () => TABS.findIndex(([id]) => id === state.tab);

  function go(tab) {
    state.tab = tab;
    updateChrome();
    renderView();
  }

  function updateChrome() {
    const nav = $('#tabs');
    if (!nav) return;
    nav.replaceChildren(...TABS.map(([id, label]) => {
      const count = id === 'mine' ? unseenCount() : 0;
      return h('button', {
        type: 'button', class: 'nav-item', role: 'tab', 'aria-selected': state.tab === id ? 'true' : 'false', onclick: () => go(id),
      }, h('span', { class: 'nav-dot', 'aria-hidden': 'true' }), h('span', { class: 'nav-label', text: label }), count ? h('span', { class: 'badge', text: count }) : null);
    }));
    renderSide();
  }

  function renderSide() {
    const side = $('#side');
    if (!side) return;
    const i = tabIndex();
    const free = state.offers.filter((o) => !o.filled && !o.mine && !o.responded).length;
    const waiting = state.matches.pending.length;
    const doneN = state.matches.done.length;
    side.replaceChildren(
      h('button', { class: 'seam up', type: 'button', 'aria-label': 'Предыдущий раздел', disabled: i <= 0, onclick: () => go(TABS[i - 1][0]) }, chevron(true)),
      h('button', { class: 'seam down', type: 'button', 'aria-label': 'Следующий раздел', disabled: i >= TABS.length - 1, onclick: () => go(TABS[i + 1][0]) }, chevron(false)),
      flake(120, 'side-flake'),
      h('div', null, h('p', { class: 'side-hi', text: 'Здравствуйте,' }), h('h2', { class: 'side-name', text: state.me.name })),
      h('ul', { class: 'stats' },
        h('li', null, h('b', { text: free }), 'объявлений ждут откликов'),
        h('li', null, h('b', { text: waiting }), 'ваших объявлений ждут откликов'),
        h('li', null, h('b', { text: doneN }), 'состоявшихся обменов')),
      state.tab === 'new' ? null : h('div', null, h('button', { class: 'btn chev', type: 'button', text: 'Повесить объявление', onclick: () => go('new') })),
      h('div', { class: 'side-how' },
        h('h3', { text: 'Как это работает' }),
        h('ol', null,
          h('li', { text: 'Объявление: сколько подарков и на какую сумму.' }),
          h('li', { text: 'Каждый отклик забирает один подарок.' }),
          h('li', { text: 'Сразу после отклика — магия и обмен контактами.' }))));
  }

  function renderView() {
    const view = $('#view');
    if (!view) return;
    view.replaceChildren();
    if (state.tab === 'feed') renderFeed(view);
    else if (state.tab === 'new') renderNew(view);
    else if (state.tab === 'mine') renderMine(view);
    else renderProfile(view);
  }

  /* ── Объявления ── */

  function renderFeed(view) {
    const list = state.offers.filter((o) => state.filter === 'all' || !o.filled);
    const seg = (id, label) => h('button', {
      class: 'btn ghost small', 'aria-pressed': state.filter === id ? 'true' : 'false',
      onclick: () => { state.filter = id; renderView(); }, text: label,
    });
    view.append(
      h('h2', { class: 'page-title', text: 'Объявления' }),
      h('p', { class: 'lede', text: 'Откликнитесь на объявление: вы получите один подарок, и сразу начнётся магия и обмен контактами с Сантой. Откликов будет ровно столько, сколько подарков.' }),
      h('div', { class: 'toolbar' }, seg('free', 'Со свободными подарками'), seg('all', 'Все')),
      list.length
        ? h('div', { class: 'ads' }, list.map(offerCard))
        : h('div', { class: 'empty' },
          h('p', { text: 'Пока нет объявлений. Станьте первым Сантой!' }),
          h('button', { class: 'btn chev', text: 'Создать объявление', onclick: () => go('new') })));
  }

  const TONES = ['#f6efff', '#fde7f5', '#eaf3ff', '#fff3e4'];

  function offerCard(o) {
    let action;
    if (o.mine) action = h('span', { class: 'state', text: 'Это ваше объявление' });
    else if (o.responded) action = h('span', { class: 'state', text: 'Вы откликнулись, контакты во вкладке «Мои обмены»' });
    else if (o.filled) action = h('span', { class: 'state', text: 'Все подарки разобраны' });
    else action = h('button', { class: 'btn chev', text: 'Откликнуться', onclick: (e) => respond(o, e.currentTarget, card) });

    const bar = h('div', { class: 'meter-bar', role: 'img', 'aria-label': `Откликнулись ${o.taken} из ${o.gifts}` },
      Array.from({ length: o.gifts }, (_, i) => h('i', { class: i < o.taken ? 'on' : '' })));

    const card = h('article', { class: 'ad' },
      o.filled ? h('span', { class: 'ad-done', text: 'Разобрано' }) : null,
      h('p', { class: 'ad-lead', text: OFFER_LEAD }),
      h('h3', { class: 'ad-main', text: offerMain(o.gifts, o.budget) }),
      o.text ? h('p', { class: 'ad-text', text: o.text }) : null,
      h('p', { class: 'ad-santa', text: `Санта: ${o.author.name}` }),
      h('details', null, h('summary', { text: 'Анкета Санты' }), profileList(o.author.profile)),
      h('div', null, bar, h('p', { class: 'meter', text: `Откликнулись: ${o.taken} из ${o.gifts}` })),
      action);
    card.style.setProperty('--tone', TONES[hashStr(o.id) % TONES.length]);
    return card;
  }

  async function respond(o, btn, card) {
    btn.disabled = true;
    try {
      await api(`/offers/${o.id}/respond`, { method: 'POST' });
      const seg = card.querySelector('.meter-bar i:not(.on)');
      if (seg && !reduceMotion()) {
        seg.classList.add('on', 'pop');
        await wait(500);
      }
      toast('Вы откликнулись — начинается магия!');
      await refreshAll();
      await checkMagic();
    } catch (ex) {
      toast(ex.message, true);
      btn.disabled = false;
      refreshAll();
    }
  }

  /* ── Новое объявление ── */

  function renderNew(view) {
    const gifts = h('input', { type: 'number', min: 1, max: 20, value: 3, required: true });
    const budget = h('input', { type: 'number', min: 100, step: 100, value: 1000, required: true });
    const text = h('textarea', { rows: 3, maxlength: 500, placeholder: 'Что вы готовы подарить, как передать, что вам интересно. Необязательно.' });
    const preview = h('p', { class: 'preview' });
    const err = h('p', { class: 'error', role: 'alert' });
    const upd = () => { preview.textContent = offerTitle(Number(gifts.value) || 1, Number(budget.value) || 0); };
    gifts.addEventListener('input', upd);
    budget.addEventListener('input', upd);
    upd();

    view.append(h('div', { class: 'form-wrap' },
      h('h2', { class: 'page-title', text: 'Новое объявление' }),
      h('p', { class: 'lede', text: 'Сколько подарков вы готовы сделать и на какую сумму каждый. Откликнуться должно ровно столько участников, сколько подарков вы указали.' }),
      h('form', {
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          try {
            await api('/offers', { method: 'POST', body: { gifts: Number(gifts.value), budget: Number(budget.value), text: text.value } });
            toast('Объявление опубликовано');
            await refreshAll();
            go('feed');
          } catch (ex) { err.textContent = ex.message; }
        },
      },
      h('div', { class: 'row' }, field('Количество подарков', gifts), field('Сумма одного подарка, ₽', budget)),
      preview,
      field('Подробности', text), err,
      h('button', { class: 'btn chev big', type: 'submit', text: 'Опубликовать' }))));
  }

  /* ── Мои обмены ── */

  function contactRow(label, text, href, copyText) {
    return h('div', { class: 'contact' },
      h('span', { class: 'contact-label', text: label }),
      href ? h('a', { href, text }) : h('b', { text }),
      h('button', { type: 'button', class: 'btn ghost small', text: 'Копировать', onclick: () => copy(copyText) }));
  }

  function partnerCard(p) {
    const rows = [];
    if (p.phone) rows.push(contactRow('Телефон', fmtPhone(p.phone), 'tel:' + p.phone, p.phone));
    if (p.email) rows.push(contactRow('Почта', p.email, 'mailto:' + p.email, p.email));
    if (!p.phone && !p.email && p.contact) rows.push(contactRow('Контакт', p.contact, null, p.contact));
    return h('article', { class: 'partner' }, h('h4', { text: p.name }), rows, p.profile ? profileList(p.profile) : null);
  }

  function renderMine(view) {
    const { done, pending } = state.matches;
    view.append(h('h2', { class: 'page-title', text: 'Мои обмены' }));

    if (!done.length && !pending.length) {
      view.append(h('div', { class: 'empty' },
        h('p', { text: 'Здесь появятся ваши объявления и отклики.' }),
        h('button', { class: 'btn chev', text: 'Посмотреть объявления', onclick: () => go('feed') })));
      return;
    }

    if (done.length) {
      view.append(h('h3', { class: 'section-title', text: 'Магия свершилась' }),
        h('div', { class: 'cards' }, done.map((m) => h('section', { class: 'exchange' },
          h('header', null,
            h('h3', { text: m.role === 'giver' ? 'Ваш получатель нашёлся' : 'Ваш Тайный Санта нашёлся' }),
            h('p', { text: m.role === 'giver' ? `Вы дарите подарок до ${money(m.budget)}` : `Подарок до ${money(m.budget)}` })),
          h('div', { class: 'cards' }, m.partners.map(partnerCard)),
          h('div', { class: 'actions' },
            h('button', { class: 'btn ghost', text: 'Показать магию ещё раз', onclick: () => replayMagic(m) }))))));
    }

    if (pending.length) {
      view.append(h('h3', { class: 'section-title', text: 'Ждут откликов' }),
        h('div', { class: 'cards' }, pending.map((m) => h('section', { class: 'exchange' },
          h('div', { class: 'pending-line' },
            h('div', null,
              h('h3', { text: offerTitle(m.gifts, m.budget) }),
              h('p', { class: 'hint', text: `Ваше объявление · откликов ${m.taken} из ${m.gifts}` })),
            m.canWithdraw ? h('button', { class: 'btn danger small', text: 'Снять объявление', onclick: () => withdraw(m) }) : null)))));
    }
  }

  async function withdraw(m) {
    if (!confirm('Снять объявление?')) return;
    try {
      await api(`/offers/${m.offerId}`, { method: 'DELETE' });
      toast('Объявление снято');
      await refreshAll();
    } catch (ex) { toast(ex.message, true); }
  }

  /* ── Анкета ── */

  function renderProfile(view) {
    const me = state.me;
    const name = h('input', { maxlength: 40, required: true, value: me.name });
    const email = h('input', { type: 'email', maxlength: 100, required: true, value: me.email || '', placeholder: 'name@gmail.com' });
    const phone = phoneInput(me.phone);
    const profile = profileFields(me.profile);
    const err = h('p', { class: 'error', role: 'alert' });
    view.append(h('div', { class: 'form-wrap' },
      h('h2', { class: 'page-title', text: 'Ваша анкета' }),
      h('p', { class: 'lede', text: 'Анкету видят другие участники в объявлениях. Почту и телефон увидят только те, с кем сложится обмен.' }),
      h('form', {
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          err.textContent = '';
          const v = { name: name.value, email: email.value, phone: phone.value };
          const problem = v.name.trim().length < 2 ? 'Укажите имя' : checkContacts(v);
          if (problem) { err.textContent = problem; return; }
          try {
            const r = await api('/me', { method: 'PUT', body: { ...v, profile: profile.read() } });
            state.me = r.me;
            toast('Анкета сохранена');
            const who = $('.who span');
            if (who) who.textContent = r.me.name;
            renderSide();
            refreshAll();
          } catch (ex) { err.textContent = ex.message; }
        },
      },
      field('Имя', name),
      field('Телефон', phone),
      field('Почта', email),
      profile.nodes, err,
      h('button', { class: 'btn chev big', type: 'submit', text: 'Сохранить' }))));
  }

  /* ───────────── Магия ───────────── */

  function playMagic(match) {
    return new Promise((resolve) => {
      const timers = [];
      const canvas = h('canvas', { class: 'magic-canvas', 'aria-hidden': 'true' });
      const line = h('p', { class: 'magic-line', role: 'status', text: 'Тсс… Санта колдует над подарками' });
      const gift = h('div', { class: 'gift', 'aria-hidden': 'true' },
        h('div', { class: 'gift-ring' }), h('div', { class: 'gift-box' }),
        h('div', { class: 'gift-lid' }, h('i', { class: 'bow l' }), h('i', { class: 'bow r' })));

      const isGiver = match.role === 'giver';
      const reveal = h('div', { class: 'magic-reveal' },
        match.partners.map(partnerCard),
        h('p', { class: 'hint', text: isGiver ? 'Загляните в анкету, договоритесь о передаче — и пусть подарок станет сюрпризом.' : 'Напишите своему Санте и договоритесь о передаче подарка.' }));

      const overlay = h('div', { class: 'magic theme-dark shake' });
      const close = h('button', { class: 'btn chev big magic-close', type: 'button', text: 'Здорово!', onclick: end });
      const stage = h('div', { class: 'magic-stage', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Обмен состоялся' }, gift, line, reveal, close);
      overlay.append(h('div', { class: 'rays', 'aria-hidden': 'true' }), canvas, stage);

      function onKey(e) { if (e.key === 'Escape' && overlay.classList.contains('reveal')) end(); }
      function end() {
        timers.forEach(clearTimeout);
        document.removeEventListener('keydown', onKey);
        overlay.classList.add('out');
        setTimeout(() => { overlay.remove(); resolve(); }, 300);
      }
      document.addEventListener('keydown', onKey);
      document.body.append(overlay);

      const showReveal = () => {
        overlay.classList.remove('shake');
        overlay.classList.add('open', 'reveal');
        line.textContent = isGiver ? 'Вы — Тайный Санта! Вот ваш получатель' : 'Ваш Тайный Санта нашёлся!';
        close.focus();
      };

      if (reduceMotion()) {
        showReveal();
      } else {
        timers.push(setTimeout(() => {
          overlay.classList.remove('shake');
          overlay.classList.add('open');
          line.textContent = 'Магия свершилась!';
          confetti(canvas);
        }, 2300));
        timers.push(setTimeout(showReveal, 3900));
      }
    });
  }

  async function replayMagic(match) {
    if (state.magicOpen) return;
    state.magicOpen = true;
    await playMagic(match);
    state.magicOpen = false;
  }

  async function checkMagic() {
    if (state.magicOpen || !state.token) return;
    const next = state.matches.done.find((m) => !m.seen);
    if (!next) return;
    state.magicOpen = true;
    await playMagic(next);
    try { await api(`/matches/${next.matchId}/seen`, { method: 'POST' }); } catch { /* повторим позже */ }
    next.seen = true;
    state.magicOpen = false;
    updateChrome();
    if (state.tab === 'mine') renderView();
    await checkMagic();
  }

  /* ───────────── Обновление данных ───────────── */

  async function refreshAll() {
    if (!state.token) return;
    try {
      const [o, m] = await Promise.all([api('/offers'), api('/matches')]);
      state.offers = o.offers;
      state.matches = m;
    } catch { return; }
    updateChrome();
    if (!state.magicOpen && (state.tab === 'feed' || state.tab === 'mine')) renderView();
  }

  async function boot() {
    renderApp();
    await refreshAll();
    checkMagic();
    clearInterval(state.timer);
    state.timer = setInterval(async () => {
      if (document.visibilityState !== 'visible') return;
      await refreshAll();
      checkMagic();
    }, 10000);
  }

  /* ───────────── Старт ───────────── */

  startSnow();

  (async () => {
    if (!state.token) return renderAuth();
    try {
      state.me = (await api('/me')).me;
      boot();
    } catch {
      endSession();
    }
  })();
})();
