import type { DatabaseLike } from './database';

/** The channel sync_capture() notifies, with this register's id, whenever it logs an own event (migration 4). */
export const SYNC_NOTIFY_CHANNEL = 'facturador_sync';

/**
 * Schema migrations. Rules for every migration:
 * - Idempotent (IF NOT EXISTS, CREATE OR REPLACE ...): SQL backups replay this DDL, and migrate() replays it after a restore.
 * - Money is numeric(14,2), quantities numeric(12,3); repositories convert to integer cents / milli-units.
 * - No serial/identity columns: a restore inserts explicit ids and would leave sequences behind.
 * - Foreign keys are DEFERRABLE INITIALLY DEFERRED, so a backup can insert rows in any order inside its transaction.
 */
export const MIGRATIONS: readonly { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
create table if not exists company (
  id smallint primary key default 1 check (id = 1),
  cuit text not null check (cuit ~ '^[0-9]{11}$'),
  razon_social text not null,
  condicion_iva text not null check (condicion_iva in ('RI', 'MONO', 'EXENTO')),
  domicilio text not null,
  inicio_actividades text not null,
  iibb text not null,
  environment text not null check (environment in ('demo', 'homo', 'prod')),
  punto_venta integer not null check (punto_venta between 1 and 99999),
  updated_at timestamptz not null default now()
);

create table if not exists setting (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists product (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  barcode text,
  description text not null,
  price numeric(14,2) not null check (price >= 0),
  iva_kind text not null check (iva_kind in ('gravado', 'exento', 'no_gravado')),
  iva_id smallint check (iva_id in (3, 4, 5, 6, 8, 9)),
  category text,
  tile_slot smallint check (tile_slot between 1 and 6),
  active boolean not null default true,
  -- lower(code || ' ' || barcode || ' ' || description) without diacritics, written by ProductRepo
  search text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((iva_kind = 'gravado') = (iva_id is not null))
);
create unique index if not exists product_tile_slot_key on product (tile_slot) where tile_slot is not null;
create index if not exists product_barcode_idx on product (barcode) where barcode is not null;

create table if not exists client (
  id uuid primary key default gen_random_uuid(),
  doc_tipo smallint not null,
  doc_nro text not null,
  razon_social text not null,
  condicion_iva_receptor_id smallint not null,
  domicilio text,
  email text,
  is_default boolean not null default false,
  -- lower(razon_social || ' ' || doc_nro) without diacritics, written by ClientRepo
  search text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists client_default_key on client (is_default) where is_default;
create unique index if not exists client_doc_key on client (doc_tipo, doc_nro) where doc_tipo <> 99;

create table if not exists sale (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'open' check (status in ('open', 'quote', 'invoiced', 'cancelled')),
  client_id uuid references client (id) on delete set null deferrable initially deferred,
  client_snapshot jsonb,
  payment_method text,
  total numeric(14,2) not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists sale_status_idx on sale (status, updated_at desc);

create table if not exists sale_line (
  sale_id uuid not null references sale (id) on delete cascade deferrable initially deferred,
  position integer not null,
  product_id uuid references product (id) on delete set null deferrable initially deferred,
  code text not null,
  description text not null,
  qty numeric(12,3) not null check (qty > 0),
  unit_price numeric(14,2) not null,
  iva_kind text not null check (iva_kind in ('gravado', 'exento', 'no_gravado')),
  iva_id smallint check (iva_id in (3, 4, 5, 6, 8, 9)),
  primary key (sale_id, position),
  check ((iva_kind = 'gravado') = (iva_id is not null))
);

create table if not exists invoice (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid references sale (id) on delete set null deferrable initially deferred,
  kind text not null check (kind in ('factura', 'nc')),
  letter text not null check (letter in ('A', 'B', 'C')),
  cbte_tipo smallint not null,
  pto_vta integer not null,
  nro integer check (nro > 0),
  cbte_fch text not null check (cbte_fch ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  status text not null default 'pending'
    check (status in ('pending', 'authorized', 'rejected', 'unknown', 'needs_review')),
  environment text not null check (environment in ('demo', 'homo', 'prod')),
  doc_tipo smallint not null,
  doc_nro text not null,
  condicion_iva_receptor_id smallint not null,
  receiver_name text not null,
  total numeric(14,2) not null,
  neto numeric(14,2) not null,
  iva numeric(14,2) not null,
  exento numeric(14,2) not null,
  no_gravado numeric(14,2) not null,
  -- [{ "ivaId": 5, "base": 4177686, "importe": 877314 }], amounts in integer cents
  alicuotas jsonb not null default '[]'::jsonb,
  cae text,
  cae_vto text check (cae_vto ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  observations jsonb not null default '[]'::jsonb,
  errors jsonb not null default '[]'::jsonb,
  qr_url text,
  review_note text,
  associated_invoice_id uuid references invoice (id) deferrable initially deferred,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- pending and rejected rows carry no number, so they never collide
  unique (environment, pto_vta, cbte_tipo, nro),
  check (status <> 'authorized' or (nro is not null and cae is not null))
);
create index if not exists invoice_sale_idx on invoice (sale_id);
create index if not exists invoice_cbte_fch_idx on invoice (cbte_fch);

create table if not exists afip_ticket (
  environment text not null check (environment in ('homo', 'prod')),
  cuit text not null,
  service text not null,
  token text not null,
  sign text not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  primary key (environment, cuit, service)
);

create table if not exists sim_state (
  id smallint primary key default 1 check (id = 1),
  state jsonb not null,
  updated_at timestamptz not null default now()
);

-- Only the passphrase-encrypted PKCS#8 (EncryptedKey) is ever stored.
create table if not exists backup_secret (
  id smallint primary key default 1 check (id = 1),
  encrypted_key jsonb not null,
  certificate_pem text,
  updated_at timestamptz not null default now()
);

create table if not exists backup_log (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  method text not null check (method in ('folder', 'share', 'download')),
  filename text not null,
  bytes integer
);
`,
  },
  {
    // Multi-register sync, local log. Backups neither write nor
    // restore these tables; SyncRepo reads and writes them.
    version: 2,
    sql: `
-- This register while sync is on (no row while it is off): its id, the AFIP environment whose invoices its log
-- carries (the mailbox's), the hybrid logical clock and the push/pull marks.
create table if not exists sync_state (
  register_id uuid primary key,
  register_name text not null,
  environment text not null check (environment in ('demo', 'homo', 'prod')),
  hlc_ms bigint not null default 0,
  hlc_counter integer not null default 0,
  last_pushed_seq bigint not null default 0,
  pull_cursor text,
  last_sync_at timestamptz
);
create unique index if not exists sync_state_one_row on sync_state ((true));

-- Append-only: this register's events (seq = max + 1) and the other registers' (their own seq).
create table if not exists sync_event (
  register_id uuid not null,
  seq bigint not null check (seq > 0),
  hlc text not null,
  kind text not null check (kind in ('product', 'client', 'invoice', 'register')),
  entity_id uuid not null,
  payload jsonb not null,
  primary key (register_id, seq)
);

-- The registers of the group, from their 'register' events (this one included).
create table if not exists sync_register (
  register_id uuid primary key,
  name text not null,
  punto_venta integer,
  hlc text not null,
  updated_at timestamptz not null default now()
);

alter table product add column if not exists sync_hlc text;
alter table client add column if not exists sync_hlc text;
alter table invoice add column if not exists sync_hlc text;
-- Local only: the register an invoice was copied from (set by SyncRepo when it applies that register's event).
-- NULL marks this register's own invoices, whatever their punto de venta: only those are numbered, recovered,
-- closed, cancelled or retried here, and only those enter this register's log.
alter table invoice add column if not exists synced_from uuid;

-- HLC text: lpad(ms, 15) '.' lpad(counter, 6) '.' register_id, compared as text. clock_timestamp(), not now():
-- now() is frozen for the whole transaction. NULL while sync is off.
create or replace function sync_next_hlc() returns text language plpgsql as $$
declare
  s record;
  wall bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  ms bigint;
  counter integer;
begin
  select register_id, hlc_ms, hlc_counter into s from sync_state;
  if not found then
    return null;
  end if;
  ms := greatest(wall, s.hlc_ms);
  counter := case when ms = s.hlc_ms then s.hlc_counter + 1 else 0 end;
  update sync_state set hlc_ms = ms, hlc_counter = counter;
  return lpad(ms::text, 15, '0') || '.' || lpad(counter::text, 6, '0') || '.' || s.register_id::text;
end
$$;

-- Raises the clock to at least a remote HLC, so the next local write is later than it.
create or replace function sync_observe_hlc(remote text) returns void language plpgsql as $$
declare
  remote_ms bigint := split_part(remote, '.', 1)::bigint;
  remote_counter integer := split_part(remote, '.', 2)::integer;
begin
  update sync_state set
    hlc_counter = case
      when remote_ms > hlc_ms then remote_counter
      when remote_ms = hlc_ms then greatest(hlc_counter, remote_counter)
      else hlc_counter
    end,
    hlc_ms = greatest(hlc_ms, remote_ms);
end
$$;

-- One function, two triggers per table. BEFORE stamps NEW.sync_hlc; AFTER appends the event for the rows BEFORE
-- stamped. Appending in BEFORE would log rows that are never written: INSERT ... ON CONFLICT DO UPDATE fires
-- BEFORE INSERT for the proposed row (with its own new id) and then BEFORE UPDATE for the row it really updates.
-- Does nothing while facturador.applying is on (applying remote events, restoring a backup). While sync is off it
-- only drops the clock of an edited row (below). Never logs a copy of another register's invoice (synced_from) nor
-- an invoice of another AFIP environment than the log's. The payload is the row without its local-only columns
-- (SyncRepo's LOCAL_ONLY lists the same ones).
create or replace function sync_capture() returns trigger language plpgsql as $$
declare
  st record;
  local_only text[];
  row_payload jsonb;
  next_seq bigint;
begin
  if current_setting('facturador.applying', true) = 'on' then
    return new;
  end if;
  local_only := array['sync_hlc', 'updated_at'] || case tg_table_name
    when 'product' then array['tile_slot', 'search']
    when 'client' then array['search', 'is_default']
    when 'invoice' then array['sale_id', 'synced_from']
    else array[]::text[]
  end;
  row_payload := to_jsonb(new) - local_only;
  select register_id, environment into st from sync_state;
  if not found then
    -- Sync is off. An edit drops the clock of the row's last synced write, so turning sync on again stamps the row
    -- from its updated_at (this edit) instead of sending the new content under that older clock.
    if tg_when = 'BEFORE' and tg_op = 'UPDATE' then
      if new.sync_hlc is not null and row_payload <> to_jsonb(old) - local_only then
        new.sync_hlc := null;
      end if;
    end if;
    return new;
  end if;
  if tg_table_name = 'client' then
    if new.is_default then
      return new;
    end if;
  end if;
  if tg_table_name = 'invoice' then
    if new.synced_from is not null or new.environment <> st.environment then
      return new;
    end if;
  end if;
  if tg_when = 'BEFORE' then
    if tg_op = 'UPDATE' then
      if row_payload = to_jsonb(old) - local_only then
        return new;
      end if;
    end if;
    new.sync_hlc := sync_next_hlc();
    return new;
  end if;
  if new.sync_hlc is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.sync_hlc is not distinct from old.sync_hlc then
      return new;
    end if;
  end if;
  select coalesce(max(seq), 0) + 1 into next_seq from sync_event where register_id = st.register_id;
  insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
    values (st.register_id, next_seq, new.sync_hlc, tg_table_name, new.id, row_payload);
  return new;
end
$$;

create or replace trigger product_sync before insert or update on product
  for each row execute function sync_capture();
create or replace trigger product_sync_log after insert or update on product
  for each row execute function sync_capture();
create or replace trigger client_sync before insert or update on client
  for each row execute function sync_capture();
create or replace trigger client_sync_log after insert or update on client
  for each row execute function sync_capture();
create or replace trigger invoice_sync before insert or update on invoice
  for each row execute function sync_capture();
create or replace trigger invoice_sync_log after insert or update on invoice
  for each row execute function sync_capture();
`,
  },
  {
    // The caja: closed cajas and the invoices each one closed.
    version: 3,
    sql: `
-- One row per closed caja, numbered 1, 2, 3... per AFIP environment (numero is unique per environment).
create table if not exists caja_cierre (
  id uuid primary key,
  environment text not null check (environment in ('demo', 'homo', 'prod')),
  numero integer not null check (numero > 0),
  closed_at timestamptz not null default now(),
  count integer not null,
  total numeric(14,2) not null,
  credit_notes numeric(14,2) not null,
  by_letter jsonb not null,
  by_payment jsonb not null,
  efectivo_inicial numeric(14,2) not null,
  efectivo_caja numeric(14,2) not null,
  efectivo_retirado numeric(14,2) not null check (efectivo_retirado >= 0),
  efectivo_final numeric(14,2) not null
);
create unique index if not exists caja_cierre_numero_key on caja_cierre (environment, numero);

-- Local only for sync: the cierre that closed an own invoice, NULL while it is in the open caja. Backups keep it.
alter table invoice add column if not exists cierre_id uuid references caja_cierre (id) deferrable initially deferred;
create index if not exists invoice_cierre_idx on invoice (cierre_id);

-- The columns of a synced row that never leave this register: sync_capture() strips them from every payload and
-- ignores them when it compares a row with its old version. SyncRepo's LOCAL_ONLY (sync-apply.ts) lists the same ones.
-- cierre_id is one of them: closing a caja logs no event and neither moves nor drops sync_hlc.
create or replace function sync_local_only(tbl text) returns text[] language sql immutable as $$
  select array['sync_hlc', 'updated_at'] || case tbl
    when 'product' then array['tile_slot', 'search']
    when 'client' then array['search', 'is_default']
    when 'invoice' then array['sale_id', 'synced_from', 'cierre_id']
    else array[]::text[]
  end
$$;

-- Migration 2's sync_capture(), reading its local-only columns from sync_local_only(). The triggers stay as
-- migration 2 made them.
create or replace function sync_capture() returns trigger language plpgsql as $$
declare
  st record;
  local_only text[];
  row_payload jsonb;
  next_seq bigint;
begin
  if current_setting('facturador.applying', true) = 'on' then
    return new;
  end if;
  local_only := sync_local_only(tg_table_name);
  row_payload := to_jsonb(new) - local_only;
  select register_id, environment into st from sync_state;
  if not found then
    -- Sync is off. An edit drops the clock of the row's last synced write, so turning sync on again stamps the row
    -- from its updated_at (this edit) instead of sending the new content under that older clock.
    if tg_when = 'BEFORE' and tg_op = 'UPDATE' then
      if new.sync_hlc is not null and row_payload <> to_jsonb(old) - local_only then
        new.sync_hlc := null;
      end if;
    end if;
    return new;
  end if;
  if tg_table_name = 'client' then
    if new.is_default then
      return new;
    end if;
  end if;
  if tg_table_name = 'invoice' then
    if new.synced_from is not null or new.environment <> st.environment then
      return new;
    end if;
  end if;
  if tg_when = 'BEFORE' then
    if tg_op = 'UPDATE' then
      if row_payload = to_jsonb(old) - local_only then
        return new;
      end if;
    end if;
    new.sync_hlc := sync_next_hlc();
    return new;
  end if;
  if new.sync_hlc is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.sync_hlc is not distinct from old.sync_hlc then
      return new;
    end if;
  end if;
  select coalesce(max(seq), 0) + 1 into next_seq from sync_event where register_id = st.register_id;
  insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
    values (st.register_id, next_seq, new.sync_hlc, tg_table_name, new.id, row_payload);
  return new;
end
$$;
`,
  },
  {
    // Live sync: one clock per column for products and clients, what this
    // register has of each other register, events from clocks that run ahead, and no hard deletes.
    version: 4,
    sql: `
-- Products and clients: column name -> HLC of the write that last set it; sync_hlc stays the greatest of them. NULL
-- while the row has no clock. Local only: an event carries the clocks as "clocks".
alter table product add column if not exists sync_clocks jsonb;
alter table client add column if not exists sync_clocks jsonb;

-- Per other register: covered_seq, below which nothing is missing (a snapshot may raise it), and held_seq, the end
-- of the contiguous run of its events stored here from seq 1 (a snapshot never raises it). Never backed up.
create table if not exists sync_coverage (
  register_id uuid primary key,
  covered_seq bigint not null default 0 check (covered_seq >= 0),
  held_seq bigint not null default 0 check (held_seq >= 0)
);

-- Remote events stamped too far ahead of local time: neither recorded nor applied until it catches up. Never backed up.
create table if not exists sync_quarantine (
  register_id uuid not null,
  seq bigint not null check (seq > 0),
  hlc text not null,
  kind text not null,
  entity_id uuid not null,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  primary key (register_id, seq)
);

alter table sync_register add column if not exists last_seen_at timestamptz;
alter table sync_state add column if not exists resync_needed boolean not null default false;

-- Migration 3's list, plus sync_clocks. SyncRepo's LOCAL_ONLY (sync-apply.ts) lists the same ones.
create or replace function sync_local_only(tbl text) returns text[] language sql immutable as $$
  select array['sync_hlc', 'updated_at'] || case tbl
    when 'product' then array['tile_slot', 'search', 'sync_clocks']
    when 'client' then array['search', 'is_default', 'sync_clocks']
    when 'invoice' then array['sale_id', 'synced_from', 'cierre_id']
    else array[]::text[]
  end
$$;

-- Columns that share one clock, so a merge never builds a row nobody wrote. CLOCK_GROUPS (sync-apply.ts) lists the same.
create or replace function sync_clock_groups(tbl text) returns jsonb language sql immutable as $$
  select case tbl
    when 'product' then '[["price", "iva_kind", "iva_id"]]'::jsonb
    when 'client' then '[["doc_tipo", "doc_nro"]]'::jsonb
    else '[]'::jsonb
  end
$$;

-- The column clocks after a local write stamped h. A new row, or one without clocks: every column at h. Otherwise
-- the old clocks (a column they lack is at the old sync_hlc), with h on each changed column and on the rest of its group.
create or replace function sync_stamp_clocks(tbl text, old_payload jsonb, new_payload jsonb, old_clocks jsonb,
    old_hlc text, h text) returns jsonb language plpgsql immutable as $$
declare
  clocks jsonb;
  col text;
  grp jsonb;
begin
  if old_payload is null or old_clocks is null then
    return coalesce((select jsonb_object_agg(k, h) from jsonb_object_keys(new_payload - 'id') k), '{}'::jsonb);
  end if;
  clocks := old_clocks;
  for col in select jsonb_object_keys(new_payload - 'id') loop
    if not clocks ? col then
      clocks := clocks || jsonb_build_object(col, coalesce(old_hlc, h));
    end if;
  end loop;
  for col in select jsonb_object_keys(new_payload - 'id') loop
    if new_payload -> col is distinct from old_payload -> col then
      clocks := clocks || jsonb_build_object(col, h);
      for grp in select jsonb_array_elements(sync_clock_groups(tbl)) loop
        if grp ? col then
          clocks := clocks || (select jsonb_object_agg(m, h) from jsonb_array_elements_text(grp) m);
        end if;
      end loop;
    end if;
  end loop;
  return clocks;
end
$$;

-- Migration 3's sync_capture(), plus the column clocks: an edit with sync off drops them with sync_hlc; BEFORE stamps
-- them; a product's or client's event carries them as "clocks", and a product's price change also the price clock it
-- overwrote ("price_base"), so a concurrent price edit can be reported. Every logged event notifies facturador_sync
-- (SYNC_NOTIFY_CHANNEL) with this register's id, so the live link pushes it at once.
create or replace function sync_capture() returns trigger language plpgsql as $$
declare
  st record;
  local_only text[];
  row_payload jsonb;
  old_payload jsonb;
  logged jsonb;
  next_seq bigint;
  h text;
begin
  if current_setting('facturador.applying', true) = 'on' then
    return new;
  end if;
  local_only := sync_local_only(tg_table_name);
  row_payload := to_jsonb(new) - local_only;
  if tg_op = 'UPDATE' then
    old_payload := to_jsonb(old) - local_only;
  end if;
  select register_id, environment into st from sync_state;
  if not found then
    -- Sync is off. An edit drops the clocks of the row's last synced write, so turning sync on again stamps the row
    -- from its updated_at (this edit) instead of sending the new content under those older clocks.
    if tg_when = 'BEFORE' and tg_op = 'UPDATE' then
      if new.sync_hlc is not null and row_payload <> old_payload then
        new.sync_hlc := null;
      end if;
      if tg_table_name in ('product', 'client') then
        if new.sync_clocks is not null and row_payload <> old_payload then
          new.sync_clocks := null;
        end if;
      end if;
    end if;
    return new;
  end if;
  if tg_table_name = 'client' then
    if new.is_default then
      return new;
    end if;
  end if;
  if tg_table_name = 'invoice' then
    if new.synced_from is not null or new.environment <> st.environment then
      return new;
    end if;
  end if;
  if tg_when = 'BEFORE' then
    if tg_op = 'UPDATE' then
      if row_payload = old_payload then
        return new;
      end if;
    end if;
    h := sync_next_hlc();
    new.sync_hlc := h;
    if tg_table_name in ('product', 'client') then
      if tg_op = 'UPDATE' then
        new.sync_clocks := sync_stamp_clocks(tg_table_name, old_payload, row_payload, old.sync_clocks, old.sync_hlc, h);
      else
        new.sync_clocks := sync_stamp_clocks(tg_table_name, null, row_payload, null, null, h);
      end if;
    end if;
    return new;
  end if;
  if new.sync_hlc is null then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.sync_hlc is not distinct from old.sync_hlc then
      return new;
    end if;
  end if;
  logged := row_payload;
  if tg_table_name in ('product', 'client') then
    logged := row_payload || jsonb_build_object('clocks', new.sync_clocks);
    if tg_table_name = 'product' and tg_op = 'UPDATE' then
      if old.sync_clocks is not null then
        if new.sync_clocks -> 'price' is distinct from old.sync_clocks -> 'price' then
          logged := logged || jsonb_build_object('price_base', old.sync_clocks -> 'price');
        end if;
      end if;
    end if;
  end if;
  select coalesce(max(seq), 0) + 1 into next_seq from sync_event where register_id = st.register_id;
  insert into sync_event (register_id, seq, hlc, kind, entity_id, payload)
    values (st.register_id, next_seq, new.sync_hlc, tg_table_name, new.id, logged);
  perform pg_notify('facturador_sync', st.register_id::text);
  return new;
end
$$;

-- Every row whose clock is an HLC starts with each synced column at that clock (a malformed one gets no column
-- clocks: turning sync on stamps it afresh). Logs nothing: facturador.applying is on, and then put back (a restore
-- runs migrate inside its own applying transaction).
do $$
declare
  applying text := current_setting('facturador.applying', true);
begin
  perform set_config('facturador.applying', 'on', true);
  update product t set sync_clocks = (
      select coalesce(jsonb_object_agg(k, t.sync_hlc), '{}'::jsonb)
        from jsonb_object_keys(to_jsonb(t) - sync_local_only('product') - 'id') k)
   where t.sync_clocks is null and t.sync_hlc ~ '^[0-9]{15}[.][0-9]{6}[.][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  update client t set sync_clocks = (
      select coalesce(jsonb_object_agg(k, t.sync_hlc), '{}'::jsonb)
        from jsonb_object_keys(to_jsonb(t) - sync_local_only('client') - 'id') k)
   where t.sync_clocks is null and t.sync_hlc ~ '^[0-9]{15}[.][0-9]{6}[.][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  perform set_config('facturador.applying', coalesce(applying, ''), true);
end
$$;

-- Bundles written while this register ran the previous version (v2 bundles it could not read) are pulled again: the
-- cursor C is marked r:C, and each pull starts at the mailbox's retention floor when C is newer than it, else at C
-- (src/app/sync/mailbox-cursor.ts). The mark stays until the re-read passes C; only then does the plain cursor
-- replace it. The mark lives on the cursor, not in a setting row, which would collide with a backup's own INSERT INTO
-- setting. A restore runs this again (the file's copy, then migrate()) but then puts the cursor back as it was
-- (restoreDatabaseSql), and a cursor already marked stays marked once.
update sync_state set pull_cursor = 'r:' || pull_cursor where pull_cursor is not null and pull_cursor not like 'r:%';

-- What this register already has of each other register, from the history recorded before this migration. Only
-- moves forward, so replaying it changes nothing. "order by e.seq limit 1", not min(): it walks sync_event_pkey and
-- stops at the end of the run instead of reading every register's whole log.
insert into sync_coverage (register_id)
  select distinct e.register_id from sync_event e
   where not exists (select 1 from sync_state s where s.register_id = e.register_id)
  on conflict (register_id) do nothing;
update sync_coverage c set covered_seq = (
  select e.seq from sync_event e
   where e.register_id = c.register_id and e.seq > c.covered_seq
     and not exists (select 1 from sync_event f where f.register_id = e.register_id and f.seq = e.seq + 1)
   order by e.seq limit 1)
 where exists (select 1 from sync_event e where e.register_id = c.register_id and e.seq = c.covered_seq + 1);
update sync_coverage c set held_seq = (
  select e.seq from sync_event e
   where e.register_id = c.register_id and e.seq > c.held_seq
     and not exists (select 1 from sync_event f where f.register_id = e.register_id and f.seq = e.seq + 1)
   order by e.seq limit 1)
 where exists (select 1 from sync_event e where e.register_id = c.register_id and e.seq = c.held_seq + 1);

-- No hard deletes (products and clients are deactivated, invoices are never deleted), so no tombstones are needed.
create or replace function sync_refuse_delete() returns trigger language plpgsql as $$
begin
  raise exception 'Facturador never deletes a %: deactivate it instead', tg_table_name using errcode = 'P0001';
end
$$;
create or replace trigger product_no_delete before delete on product
  for each row execute function sync_refuse_delete();
create or replace trigger client_no_delete before delete on client
  for each row execute function sync_refuse_delete();
create or replace trigger invoice_no_delete before delete on invoice
  for each row execute function sync_refuse_delete();
`,
  },
  {
    // Register signatures.
    version: 5,
    sql: `
-- The writing register's proof (SyncEvent.sig), kept for the other registers' events so this one can relay them. This
-- register's own events have none here: they are signed when sent.
alter table sync_event add column if not exists sig text;
alter table sync_quarantine add column if not exists sig text;
-- Why an event kept as seen was refused (SyncConflictReason); NULL for one that applied.
alter table sync_event add column if not exists refused text;
`,
  },
];

/**
 * Every app table, parents before children (the order backups write their INSERTs in). The sync tables (sync_state,
 * sync_event, sync_register, sync_coverage, sync_quarantine) are deliberately not here: backups neither write nor
 * replace them.
 */
export const SCHEMA_TABLES_IN_ORDER: readonly string[] = [
  'company',
  'setting',
  'product',
  'client',
  'sale',
  'sale_line',
  'caja_cierre',
  'invoice',
  'afip_ticket',
  'sim_state',
  'backup_secret',
  'backup_log',
];

/** Applies the pending migrations and returns the schema version. */
export async function migrate(db: DatabaseLike): Promise<number> {
  await db.exec(
    'create table if not exists schema_migration (version integer primary key, applied_at timestamptz not null default now())',
  );
  const [row] = await db.query<{ version: number | null }>('select max(version) as version from schema_migration');
  let current = row?.version ?? 0;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    // One simple-protocol message runs as one implicit transaction: the DDL and its log row commit together.
    await db.exec(`${m.sql}\ninsert into schema_migration (version) values (${m.version}) on conflict (version) do nothing;`);
    current = m.version;
  }
  return current;
}
