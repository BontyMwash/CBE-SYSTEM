-- ============================================================
-- Migration 040 — SMS: Scheduled SMS, Recipients (extra contacts),
--                 SMS Credits, plus support for Announcements and
--                 Academic Alerts (those two reuse existing tables).
-- Safe to run more than once. Run in Supabase -> SQL Editor.
-- ============================================================

-- ---------- Scheduled SMS ----------
alter table sms_queue     add column if not exists scheduled_at timestamptz;
alter table sms_campaigns add column if not exists scheduled_at timestamptz;
create index if not exists idx_sms_queue_scheduled on sms_queue(status, scheduled_at);

-- The gateway must not pick up a message before its time.
create or replace function public.sms_claim_queue_batch(p_device_id uuid, p_limit int default 10)
returns setof sms_queue
language plpgsql security definer set search_path = public as $$
declare
  v_school uuid;
begin
  select school_id into v_school from sms_devices where id = p_device_id;
  if v_school is null then
    return;
  end if;

  return query
    update sms_queue
    set status = 'sending', locked_at = now(), attempts = attempts + 1, device_id = p_device_id
    where id in (
      select q.id from sms_queue q
      where q.status = 'pending'
        and q.school_id = v_school
        and (q.scheduled_at is null or q.scheduled_at <= now())
        and (
          q.device_id = p_device_id
          or q.device_id is null
          or q.device_id in (
            select d.id from sms_devices d
            where d.school_id = v_school and d.status in ('pending', 'disabled')
          )
        )
      order by q.created_at
      limit greatest(1, least(p_limit, 50))
      for update skip locked
    )
    returning *;
end;
$$;
revoke execute on function public.sms_claim_queue_batch(uuid, int) from public, anon, authenticated;

-- Change the send time of a campaign's still-pending messages
-- (p_when = null means "send now"). Admin of that school only.
create or replace function public.sms_reschedule_campaign(p_campaign_id uuid, p_when timestamptz)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_school uuid;
begin
  select school_id into v_school from sms_campaigns where id = p_campaign_id;
  if v_school is null then raise exception 'Campaign not found'; end if;
  if not (is_superadmin() or (app_current_role() = 'admin' and v_school = current_school_id() and school_active())) then
    raise exception 'Not allowed';
  end if;
  update sms_queue set scheduled_at = p_when where campaign_id = p_campaign_id and status = 'pending';
  update sms_campaigns set scheduled_at = p_when where id = p_campaign_id;
end;
$$;
grant execute on function public.sms_reschedule_campaign(uuid, timestamptz) to authenticated;

-- ---------- Recipients: extra contacts (staff, board, PTA ...) ----------
create table if not exists sms_contacts (
  id          uuid primary key default gen_random_uuid(),
  school_id   uuid not null references schools(id) on delete cascade,
  name        text not null,
  phone       text not null,
  group_name  text not null default 'General',
  created_by  uuid references profiles(id) on delete set null,
  created_at  timestamptz not null default now(),
  unique (school_id, phone)
);
create index if not exists idx_sms_contacts_school on sms_contacts(school_id);
alter table sms_contacts enable row level security;
drop policy if exists "select contacts in own school" on sms_contacts;
drop policy if exists "admin insert contacts" on sms_contacts;
drop policy if exists "admin update contacts" on sms_contacts;
drop policy if exists "admin delete contacts" on sms_contacts;
create policy "select contacts in own school" on sms_contacts
  for select using (is_superadmin() or school_id = current_school_id());
create policy "admin insert contacts" on sms_contacts
  for insert with check (is_superadmin() or (app_current_role() = 'admin' and school_id = current_school_id() and school_active()));
create policy "admin update contacts" on sms_contacts
  for update using (is_superadmin() or (app_current_role() = 'admin' and school_id = current_school_id() and school_active()));
create policy "admin delete contacts" on sms_contacts
  for delete using (is_superadmin() or (app_current_role() = 'admin' and school_id = current_school_id() and school_active()));

-- ---------- SMS Credits: cost per SMS + airtime/bundle top-ups ----------
alter table sms_settings add column if not exists cost_per_sms numeric(8,2) not null default 1.00 check (cost_per_sms >= 0);
alter table sms_settings add column if not exists credit_alert_kes numeric(10,2) not null default 200 check (credit_alert_kes >= 0);

create table if not exists sms_credit_topups (
  id          uuid primary key default gen_random_uuid(),
  school_id   uuid not null references schools(id) on delete cascade,
  amount_kes  numeric(10,2) not null check (amount_kes > 0),
  note        text not null default '',
  created_by  uuid references profiles(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists idx_sms_topups_school on sms_credit_topups(school_id, created_at);
alter table sms_credit_topups enable row level security;
drop policy if exists "select topups in own school" on sms_credit_topups;
drop policy if exists "admin insert topups" on sms_credit_topups;
drop policy if exists "admin delete topups" on sms_credit_topups;
create policy "select topups in own school" on sms_credit_topups
  for select using (is_superadmin() or school_id = current_school_id());
create policy "admin insert topups" on sms_credit_topups
  for insert with check (is_superadmin() or (app_current_role() = 'admin' and school_id = current_school_id() and school_active()));
create policy "admin delete topups" on sms_credit_topups
  for delete using (is_superadmin() or (app_current_role() = 'admin' and school_id = current_school_id() and school_active()));
