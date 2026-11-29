-- v10: recibos leídos por WhatsApp que esperan confirmación ("sí" / "no").
-- Solo los usa el webhook con la service role; no se guardan las fotos.
create table if not exists whatsapp_pending_receipts (
  id uuid primary key default gen_random_uuid(),
  phone text not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  household_id uuid not null references households(id) on delete cascade,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 minutes'
);
create index if not exists whatsapp_pending_receipts_phone_idx on whatsapp_pending_receipts (phone, created_at desc);
alter table whatsapp_pending_receipts enable row level security;
-- Sin políticas: solo el webhook (service role) la usa.
