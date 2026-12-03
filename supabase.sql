-- Тайный Санта: база данных и «сервер» для Supabase.
-- Supabase → SQL Editor → New query → вставить весь файл → Run.

create extension if not exists pgcrypto with schema extensions;

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  name text not null, login text unique not null,
  email text unique not null, phone text unique not null,
  pass text not null, profile jsonb not null default '{}',
  created_at timestamptz not null default now());
create table if not exists sessions (
  token text primary key,
  user_id uuid not null references users on delete cascade,
  created_at timestamptz not null default now());
create table if not exists offers (
  id uuid primary key default gen_random_uuid(),
  author_id uuid not null references users on delete cascade,
  gifts int not null, budget int not null, descr text not null default '',
  created_at timestamptz not null default now());
create table if not exists responses (
  id uuid primary key default gen_random_uuid(),
  offer_id uuid not null references offers on delete cascade,
  user_id uuid not null references users on delete cascade,
  at timestamptz not null default now(),
  status text not null default 'active',          -- active | cancelled
  cancelled_by uuid, cancelled_at timestamptz,
  seen_giver boolean not null default false,
  seen_recipient boolean not null default false);
create unique index if not exists one_active_response on responses (offer_id, user_id) where status = 'active';
create table if not exists lockouts (
  key text primary key, fails int not null default 0,
  last_at timestamptz not null default now(), locked_until timestamptz);

-- Прямой доступ к таблицам закрыт: всё идёт только через функцию api()
alter table users enable row level security;
alter table sessions enable row level security;
alter table offers enable row level security;
alter table responses enable row level security;
alter table lockouts enable row level security;

-- ───── Помощники ─────
create or replace function ms(t timestamptz) returns bigint language sql immutable as
$$ select (extract(epoch from t) * 1000)::bigint $$;

create or replace function norm_phone(s text) returns text language sql immutable as
$$ select case when d ~ '^[78][3489][0-9]{9}$' and d !~ '^[78]([0-9])\1{9}$' then '+7' || substr(d, 2) end
   from (select regexp_replace(coalesce(s, ''), '\D', '', 'g') as d) t $$;

create or replace function err(s int, m text, x jsonb default '{}') returns jsonb language sql immutable as
$$ select jsonb_build_object('__err', true, 'status', s, 'error', m) || x $$;

create or replace function contact_view(u users) returns jsonb language sql stable as
$$ select jsonb_build_object('name', u.name, 'phone', u.phone, 'email', u.email, 'contact', '') $$;

create or replace function me_view(u users) returns jsonb language sql stable as
$$ select jsonb_build_object('id', u.id, 'name', u.name, 'login', u.login, 'email', u.email,
                             'phone', u.phone, 'contact', '', 'profile', u.profile) $$;

create or replace function offer_view(o offers, uid uuid) returns jsonb language sql stable as
$$ select jsonb_build_object('id', o.id, 'gifts', o.gifts, 'budget', o.budget, 'text', o.descr,
    'createdAt', ms(o.created_at), 'taken', t.n, 'filled', t.n >= o.gifts, 'mine', o.author_id = uid,
    'responded', exists (select 1 from responses r where r.offer_id = o.id and r.user_id = uid and r.status = 'active'),
    'author', jsonb_build_object('id', a.id, 'name', a.name, 'profile', a.profile))
   from users a, (select count(*)::int n from responses r where r.offer_id = o.id and r.status = 'active') t
   where a.id = o.author_id $$;

-- ───── Единая точка входа: api(метод, путь, тело, токен) ─────
create or replace function api(p_method text, p_path text, p_body jsonb, p_token text)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  b jsonb := coalesce(p_body, '{}'::jsonb);
  ure text := '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  me users; u users; ofr offers; lk lockouts;
  m text[]; k text; ident text; pw text; nm text; lg text; em text; ph text; tok text;
  pf jsonb; n int; g int; bu int; res jsonb := '[]';
begin
  nm := left(btrim(regexp_replace(coalesce(b->>'name', ''), '\s+', ' ', 'g')), 40);
  lg := lower(left(btrim(coalesce(b->>'login', '')), 30));
  em := lower(left(btrim(coalesce(b->>'email', '')), 100));
  ph := norm_phone(b->>'phone');
  pw := coalesce(b->>'password', '');
  pf := case when jsonb_typeof(b->'profile') = 'object' then b->'profile' else '{}'::jsonb end;

  if (p_method = 'POST' and p_path = '/register') or (p_method = 'PUT' and p_path = '/me') then
    if length(nm) < 2 then return err(400, 'Укажите имя (не короче 2 символов)'); end if;
    if em !~ '^[a-z0-9._%+-]+@([a-z0-9-]+\.)+[a-z]{2,24}$' then return err(400, 'Укажите настоящую почту, например name@gmail.com'); end if;
    if ph is null then return err(400, 'Укажите настоящий телефон в формате +7 (900) 123-45-67'); end if;
    if length(pf::text) > 4000 then return err(400, 'Анкета слишком длинная'); end if;
  end if;

  if p_method = 'POST' and p_path = '/register' then
    if lg !~ '^[a-z0-9_.-]{3,30}$' then return err(400, 'Логин: 3–30 символов, латиница, цифры и знаки _ . -'); end if;
    if length(pw) < 8 or length(pw) > 16 then return err(400, 'Пароль должен быть от 8 до 16 символов'); end if;
    if exists (select 1 from users where login = lg) then return err(409, 'Такой логин уже занят'); end if;
    if exists (select 1 from users where email = em) then return err(409, 'Эта почта уже зарегистрирована'); end if;
    if exists (select 1 from users where phone = ph) then return err(409, 'Этот телефон уже зарегистрирован'); end if;
    insert into users (name, login, email, phone, pass, profile)
      values (nm, lg, em, ph, crypt(pw, gen_salt('bf')), pf) returning * into u;
    tok := encode(gen_random_bytes(24), 'hex');
    insert into sessions (token, user_id) values (tok, u.id);
    return jsonb_build_object('token', tok, 'me', me_view(u));
  end if;

  if p_method = 'POST' and p_path = '/login' then
    ident := lower(btrim(coalesce(b->>'login', '')));
    pw := left(pw, 200);
    select * into u from users where email = ident or login = ident or phone = norm_phone(ident) limit 1;
    k := coalesce('u:' || u.id::text, 'x:' || md5(ident));
    delete from lockouts where key = k
      and (locked_until <= now() or (locked_until is null and last_at < now() - interval '1 hour'));
    select * into lk from lockouts where key = k;
    if found and lk.locked_until is not null then
      return err(423, 'Вход заблокирован на 1 час из-за неверных попыток. Попробуйте позже.',
                 jsonb_build_object('attemptsLeft', 0, 'blockedUntil', ms(lk.locked_until)));
    end if;
    if u.id is null or u.pass <> crypt(pw, u.pass) then
      insert into lockouts (key, fails) values (k, 1)
        on conflict (key) do update set fails = lockouts.fails + 1, last_at = now()
        returning * into lk;
      if lk.fails >= 3 then
        update lockouts set locked_until = now() + interval '1 hour' where key = k returning * into lk;
        return err(423, 'Вход заблокирован на 1 час из-за неверных попыток. Попробуйте позже.',
                   jsonb_build_object('attemptsLeft', 0, 'blockedUntil', ms(lk.locked_until)));
      end if;
      return err(401, 'Неправильный логин или пароль, повторите попытку!', jsonb_build_object('attemptsLeft', 3 - lk.fails));
    end if;
    delete from lockouts where key = k;
    tok := encode(gen_random_bytes(24), 'hex');
    insert into sessions (token, user_id) values (tok, u.id);
    return jsonb_build_object('token', tok, 'me', me_view(u));
  end if;

  -- дальше нужна авторизация
  select users.* into me from sessions s join users on users.id = s.user_id where s.token = p_token;
  if not found then return err(401, 'Нужно войти в аккаунт'); end if;

  if p_method = 'GET' and p_path = '/me' then return jsonb_build_object('me', me_view(me)); end if;

  if p_method = 'PUT' and p_path = '/me' then
    if exists (select 1 from users where id <> me.id and email = em) then return err(409, 'Эта почта уже зарегистрирована'); end if;
    if exists (select 1 from users where id <> me.id and phone = ph) then return err(409, 'Этот телефон уже зарегистрирован'); end if;
    update users set name = nm, email = em, phone = ph, profile = pf where id = me.id returning * into me;
    return jsonb_build_object('me', me_view(me));
  end if;

  if p_method = 'POST' and p_path = '/logout' then
    delete from sessions where token = p_token;
    return jsonb_build_object('ok', true);
  end if;

  if p_method = 'GET' and p_path = '/offers' then
    for ofr in select * from offers order by created_at desc limit 300 loop
      res := res || offer_view(ofr, me.id);
    end loop;
    return jsonb_build_object('offers', res);
  end if;

  if p_method = 'POST' and p_path = '/offers' then
    g := case when coalesce(b->>'gifts', '') ~ '^[0-9]{1,2}$' then (b->>'gifts')::int end;
    bu := case when coalesce(b->>'budget', '') ~ '^[0-9]{1,7}$' then (b->>'budget')::int end;
    if g is null or g not between 1 and 20 then return err(400, 'Количество подарков — от 1 до 20'); end if;
    if bu is null or bu not between 1 and 1000000 then return err(400, 'Укажите сумму одного подарка в рублях'); end if;
    insert into offers (author_id, gifts, budget, descr)
      values (me.id, g, bu, left(btrim(coalesce(b->>'text', '')), 500)) returning * into ofr;
    return jsonb_build_object('offer', offer_view(ofr, me.id));
  end if;

  m := regexp_match(p_path, '^/offers/(' || ure || ')(/respond)?$');
  if m is not null then
    select * into ofr from offers where id = m[1]::uuid for update;
    if not found then return err(404, 'Предложение не найдено'); end if;
    select count(*) into n from responses where offer_id = ofr.id and status = 'active';

    if m[2] is not null and p_method = 'POST' then
      if ofr.author_id = me.id then return err(400, 'На своё объявление откликнуться нельзя'); end if;
      if n >= ofr.gifts then return err(409, 'Все подарки в этом объявлении уже разобраны'); end if;
      if exists (select 1 from responses where offer_id = ofr.id and user_id = me.id and status = 'active') then
        return err(409, 'Вы уже откликнулись на это объявление');
      end if;
      insert into responses (offer_id, user_id) values (ofr.id, me.id);
      return jsonb_build_object('offer', offer_view(ofr, me.id), 'matched', true);
    end if;

    if m[2] is null and p_method = 'DELETE' then
      if ofr.author_id <> me.id then return err(403, 'Можно снять только своё объявление'); end if;
      if n > 0 then return err(409, 'Есть активные обмены. Сначала откажитесь от них, потом снимите объявление'); end if;
      delete from offers where id = ofr.id;
      return jsonb_build_object('ok', true);
    end if;
  end if;

  if p_method = 'GET' and p_path = '/matches' then
    return jsonb_build_object(
      'done', coalesce((
        select jsonb_agg(jsonb_build_object(
            'offerId', o2.id, 'budget', o2.budget, 'matchId', r2.id, 'at', ms(r2.at),
            'role', case when o2.author_id = me.id then 'giver' else 'recipient' end,
            'seen', case when o2.author_id = me.id then r2.seen_giver else r2.seen_recipient end,
            'partners', jsonb_build_array(case when o2.author_id = me.id
                then contact_view(p) || jsonb_build_object('profile', p.profile) else contact_view(p) end)
          ) order by r2.at desc)
        from responses r2 join offers o2 on o2.id = r2.offer_id
        join users p on p.id = case when o2.author_id = me.id then r2.user_id else o2.author_id end
        where r2.status = 'active' and (o2.author_id = me.id or r2.user_id = me.id)), '[]'::jsonb),
      'pending', coalesce((
        select jsonb_agg(jsonb_build_object('offerId', o3.id, 'gifts', o3.gifts, 'budget', o3.budget,
            'text', o3.descr, 'role', 'giver', 'taken', t.n, 'canWithdraw', t.n = 0) order by o3.created_at desc)
        from offers o3,
          lateral (select count(*)::int n from responses where offer_id = o3.id and status = 'active') t
        where o3.author_id = me.id and t.n < o3.gifts), '[]'::jsonb),
      'cancelled', coalesce((
        select jsonb_agg(jsonb_build_object('matchId', r4.id, 'budget', o4.budget, 'at', ms(r4.cancelled_at),
            'by', case when r4.cancelled_by = me.id then 'me' else 'partner' end,
            'role', case when o4.author_id = me.id then 'giver' else 'recipient' end,
            'partner', p4.name) order by r4.cancelled_at desc)
        from responses r4 join offers o4 on o4.id = r4.offer_id
        join users p4 on p4.id = case when o4.author_id = me.id then r4.user_id else o4.author_id end
        where r4.status = 'cancelled' and (o4.author_id = me.id or r4.user_id = me.id)), '[]'::jsonb));
  end if;

  m := regexp_match(p_path, '^/matches/(' || ure || ')/(seen|cancel)$');
  if m is not null and p_method = 'POST' then
    if m[2] = 'seen' then
      update responses rr set seen_giver = rr.seen_giver or oo.author_id = me.id,
                              seen_recipient = rr.seen_recipient or rr.user_id = me.id
        from offers oo
        where oo.id = rr.offer_id and rr.id = m[1]::uuid and (oo.author_id = me.id or rr.user_id = me.id);
      if not found then return err(404, 'Обмен не найден'); end if;
    else
      update responses rr set status = 'cancelled', cancelled_by = me.id, cancelled_at = now()
        from offers oo
        where oo.id = rr.offer_id and rr.id = m[1]::uuid and rr.status = 'active'
          and (oo.author_id = me.id or rr.user_id = me.id);
      if not found then return err(404, 'Обмен не найден или уже отменён'); end if;
    end if;
    return jsonb_build_object('ok', true);
  end if;

  return err(404, 'Не найдено');
end $$;

-- Наружу доступна только api()
revoke all on all tables in schema public from anon, authenticated;
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function api(text, text, jsonb, text) to anon, authenticated;
