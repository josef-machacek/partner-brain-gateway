-- Poznámky (deník po dnech + stránky ve složkách), sdílené mezi desktopem, iPhonem a asistentkou.
create table if not exists notes (
  id          text primary key,                 -- stránka: vlastní id; den: 'day:YYYY-MM-DD'
  kind        text not null check (kind in ('day','page')),
  day         date,
  title       text not null default '',
  folder      text not null default '',
  text        text not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  deleted_at  timestamptz                        -- smazané zůstávají jako značka, ať se nevrátí z jiného zařízení
);
create index if not exists notes_updated_at_idx on notes (updated_at);
-- Přístup jen přes gateway se servisním klíčem
alter table notes enable row level security;
