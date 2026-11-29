-- v11: Compras y despensa.
-- Productos de la despensa (con marca y presentación), precios por compra,
-- cosas sueltas agregadas a la lista, compras realizadas y la configuración
-- de cada cuánto compran (grande cada 15 días, perecibles cada semana).

create table if not exists pantry_items (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  name text not null check (char_length(name) <= 80),
  brand text check (char_length(brand) <= 60),
  size text check (char_length(size) <= 40),
  grupo text not null default 'Básicos',
  frequency text not null default 'quincenal' check (frequency in ('quincenal', 'semanal')),
  status text not null default 'ok' check (status in ('ok', 'low', 'out')),
  default_qty numeric not null default 1 check (default_qty > 0),
  last_price numeric check (last_price >= 0),
  last_price_date date,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists shopping_trips (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  kind text not null check (kind in ('quincenal', 'semanal', 'extra')),
  store text,
  trip_date date not null default current_date,
  planned_total numeric not null default 0,
  actual_total numeric not null default 0,
  items_count int not null default 0,
  off_list_count int not null default 0,
  expense_id uuid references expenses(id) on delete set null,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists pantry_prices (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  item_id uuid not null references pantry_items(id) on delete cascade,
  trip_id uuid references shopping_trips(id) on delete set null,
  unit_price numeric not null check (unit_price >= 0),
  qty numeric not null default 1,
  purchased_on date not null default current_date,
  created_at timestamptz not null default now()
);

create table if not exists shopping_extras (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  name text not null check (char_length(name) <= 80),
  qty numeric not null default 1,
  est_price numeric,
  kind text not null default 'quincenal' check (kind in ('quincenal', 'semanal')),
  added_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists shopping_settings (
  household_id uuid primary key references households(id) on delete cascade,
  next_big_date date,
  weekly_day int check (weekly_day between 0 and 6), -- 0 = domingo
  budget_quincenal numeric,
  budget_semanal numeric,
  default_store text default 'Supermaxi',
  updated_at timestamptz not null default now()
);

create index if not exists pantry_items_household_idx on pantry_items (household_id);
create index if not exists pantry_prices_item_idx on pantry_prices (item_id, purchased_on desc);
create index if not exists shopping_trips_household_idx on shopping_trips (household_id, trip_date desc);

do $$
declare t text;
begin
  foreach t in array array['pantry_items', 'shopping_trips', 'pantry_prices', 'shopping_extras', 'shopping_settings'] loop
    execute format('alter table %I enable row level security', t);
    execute format('drop policy if exists "hogar" on %I', t);
    execute format(
      'create policy "hogar" on %I for all using (household_id in (select my_household_ids())) with check (household_id in (select my_household_ids()))',
      t
    );
  end loop;
end $$;
