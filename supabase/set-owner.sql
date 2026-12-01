-- In Supabase SQL Editor, replace the all-zero UUID with the User UID from Authentication → Users.
-- Leave this file unchanged in the GitHub repository.
do $$
declare
  account constant uuid := '00000000-0000-0000-0000-000000000000';
begin
  if not exists (select 1 from auth.users where id = account) then
    raise exception 'Replace the placeholder with your existing Supabase User UID';
  end if;
  if exists (select 1 from poly_private.owner_account where user_id <> account) then
    raise exception 'POLY DROP already has a different owner. Existing data was preserved.';
  end if;
  insert into poly_private.owner_account (singleton, user_id)
  values (true, account)
  on conflict (singleton) do nothing;
end
$$;
