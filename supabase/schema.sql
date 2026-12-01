-- Run in Supabase SQL Editor as postgres, then set the owner as described in README.md.
begin;

create schema if not exists poly_private;
revoke all on schema poly_private from public, anon, authenticated;

create table if not exists poly_private.owner_account (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null references auth.users(id)
);
revoke all on poly_private.owner_account from public, anon, authenticated;

create or replace function public.poly_is_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from poly_private.owner_account
    where singleton and user_id = (select auth.uid())
  )
$$;
revoke all on function public.poly_is_owner() from public, anon, authenticated;
grant execute on function public.poly_is_owner() to anon, authenticated;

create table if not exists public.poly_entries (
  id uuid primary key,
  owner_id uuid not null references auth.users(id),
  body text not null default '' check (char_length(body) <= 200000),
  attachments jsonb not null default '[]' check (
    jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 20
  ),
  pinned boolean not null default false,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  revision integer not null default 1,
  check (deleted_at is not null or body ~ '[^[:space:]]' or jsonb_array_length(attachments) > 0)
);
create index if not exists poly_entries_feed_idx
  on public.poly_entries (owner_id, created_at desc, id desc) where deleted_at is null;
create index if not exists poly_entries_cleanup_idx
  on public.poly_entries (owner_id, deleted_at) where deleted_at is not null and attachments <> '[]'::jsonb;

alter table public.poly_entries enable row level security;
revoke all on public.poly_entries from public, anon, authenticated;
grant select on public.poly_entries to authenticated;
grant insert (id, owner_id, body, attachments) on public.poly_entries to authenticated;
grant update (body, pinned, deleted_at, attachments) on public.poly_entries to authenticated;

drop policy if exists poly_entries_owner_select on public.poly_entries;
create policy poly_entries_owner_select on public.poly_entries for select to authenticated
  using (owner_id = (select auth.uid()) and (select public.poly_is_owner()));
drop policy if exists poly_entries_owner_insert on public.poly_entries;
create policy poly_entries_owner_insert on public.poly_entries for insert to authenticated
  with check (owner_id = (select auth.uid()) and (select public.poly_is_owner()));
drop policy if exists poly_entries_owner_update on public.poly_entries;
create policy poly_entries_owner_update on public.poly_entries for update to authenticated
  using (owner_id = (select auth.uid()) and (select public.poly_is_owner()))
  with check (owner_id = (select auth.uid()) and (select public.poly_is_owner()));

insert into storage.buckets (id, name, public, file_size_limit)
values ('poly-drop-private', 'poly-drop-private', false, 50000000)
on conflict (id) do update set public = false, file_size_limit = 50000000;

-- This guard keeps even broad permissive Storage policies from exposing this bucket.
drop policy if exists poly_storage_guard on storage.objects;
create policy poly_storage_guard on storage.objects as restrictive for all to public
  using (
    bucket_id <> 'poly-drop-private'
    or ((select public.poly_is_owner()) and split_part(name, '/', 1) = ((select auth.uid())::text))
  )
  with check (
    bucket_id <> 'poly-drop-private'
    or ((select public.poly_is_owner()) and split_part(name, '/', 1) = ((select auth.uid())::text))
  );
drop policy if exists poly_storage_read on storage.objects;
create policy poly_storage_read on storage.objects for select to authenticated
  using (bucket_id = 'poly-drop-private' and (select public.poly_is_owner()));
drop policy if exists poly_storage_upload on storage.objects;
create policy poly_storage_upload on storage.objects for insert to authenticated
  with check (
    bucket_id = 'poly-drop-private' and (select public.poly_is_owner())
    and name ~ '^[0-9a-f-]{36}/[0-9a-f-]{36}/([0-9]|1[0-9])(-preview[.]jpg)?$'
    and not exists (
      select 1 from public.poly_entries e where e.id::text = split_part(name, '/', 2)
    )
  );
drop policy if exists poly_storage_cleanup on storage.objects;
create policy poly_storage_cleanup on storage.objects for delete to authenticated
  using (
    bucket_id = 'poly-drop-private' and (select public.poly_is_owner())
    and exists (
      select 1 from public.poly_entries e
      where e.id::text = split_part(name, '/', 2) and e.deleted_at is not null
    )
  );

create or replace function poly_private.prepare_entry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  item jsonb;
  ordinal bigint;
  expected text;
  preview text;
  total numeric := 0;
begin
  if tg_op = 'INSERT' then
    for item, ordinal in
      select value, ordinality from jsonb_array_elements(new.attachments) with ordinality
    loop
      expected := new.owner_id::text || '/' || new.id::text || '/' || (ordinal - 1)::text;
      preview := item ->> 'preview';
      if jsonb_typeof(item -> 'name') is distinct from 'string'
        or coalesce(char_length(item ->> 'name'), 0) not between 1 and 2048
        or item ->> 'path' is distinct from expected
        or jsonb_typeof(item -> 'photo') is distinct from 'boolean'
        or jsonb_typeof(item -> 'size') is distinct from 'number'
        or (item ->> 'size')::numeric not between 0 and 50000000
        or (preview is not null and (
          preview <> expected || '-preview.jpg' or item ->> 'photo' <> 'true'
        ))
      then
        raise exception 'Invalid attachment metadata' using errcode = '22023';
      end if;
      total := total + (item ->> 'size')::numeric;
      if not exists (
        select 1 from storage.objects where bucket_id = 'poly-drop-private' and name = expected
      ) or (preview is not null and not exists (
        select 1 from storage.objects where bucket_id = 'poly-drop-private' and name = preview
      )) then
        raise exception 'Attachment upload is incomplete' using errcode = '22023';
      end if;
    end loop;
    if total > 100000000 then
      raise exception 'Entry attachments exceed 100 MB' using errcode = '22023';
    end if;
    return new;
  end if;

  if old.deleted_at is not null then
    if new.attachments <> old.attachments and new.attachments <> '[]'::jsonb then
      raise exception 'Cannot replace deleted attachments' using errcode = '22023';
    end if;
    new.deleted_at := old.deleted_at;
    new.body := '';
    new.pinned := false;
  elsif new.deleted_at is not null then
    new.deleted_at := now();
    new.body := '';
    new.pinned := false;
    new.attachments := old.attachments;
  elsif new.attachments is distinct from old.attachments then
    raise exception 'Cannot replace published attachments' using errcode = '22023';
  end if;
  new.revision := old.revision + 1;
  return new;
end
$$;
revoke all on function poly_private.prepare_entry() from public, anon, authenticated;
drop trigger if exists poly_prepare_entry on public.poly_entries;
create trigger poly_prepare_entry before insert or update on public.poly_entries
  for each row execute function poly_private.prepare_entry();

do $$
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'poly_entries'
  ) then
    alter publication supabase_realtime add table public.poly_entries;
  end if;
end
$$;

commit;
