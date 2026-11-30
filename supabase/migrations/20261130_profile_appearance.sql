alter table public.profiles add column if not exists avatar_path text;

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, display_name, avatar_path)
  values (
    new.id,
    coalesce(
      nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
      split_part(coalesce(new.email, 'member'), '@', 1)
    ),
    case
      when new.raw_user_meta_data ->> 'avatar_path' like new.id::text || '/%'
        then new.raw_user_meta_data ->> 'avatar_path'
      else null
    end
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

create or replace function public.sync_profile_from_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.profiles
  set display_name = coalesce(
        nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
        split_part(coalesce(new.email, 'member'), '@', 1)
      ),
      avatar_path = case
        when new.raw_user_meta_data ->> 'avatar_path' like new.id::text || '/%'
          then new.raw_user_meta_data ->> 'avatar_path'
        else null
      end
  where id = new.id;
  return new;
end;
$$;

drop trigger if exists sync_profile_after_auth_update on auth.users;
create trigger sync_profile_after_auth_update
  after update of raw_user_meta_data on auth.users
  for each row
  when (new.raw_user_meta_data is distinct from old.raw_user_meta_data)
  execute procedure public.sync_profile_from_auth_user();

revoke execute on function public.sync_profile_from_auth_user() from public, anon, authenticated;

drop function if exists public.search_profiles(text);
create function public.search_profiles(search_term text)
returns table (id uuid, display_name text, avatar_path text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if char_length(trim(coalesce(search_term, ''))) < 2 then
    return;
  end if;

  return query
    select p.id, p.display_name, p.avatar_path
    from public.profiles p
    where p.id <> auth.uid()
      and p.display_name ilike '%' || trim(search_term) || '%'
    order by p.display_name
    limit 30;
end;
$$;

drop function if exists public.list_my_friend_requests();
create function public.list_my_friend_requests()
returns table (
  request_id uuid,
  other_user_id uuid,
  other_name text,
  other_avatar_path text,
  direction text,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    r.id,
    other_profile.id,
    other_profile.display_name,
    other_profile.avatar_path,
    case when r.recipient_id = auth.uid() then 'incoming' else 'outgoing' end,
    r.created_at
  from public.friend_requests r
  join public.profiles other_profile
    on other_profile.id = case
      when r.sender_id = auth.uid() then r.recipient_id
      else r.sender_id
    end
  where r.status = 'pending'
    and auth.uid() in (r.sender_id, r.recipient_id)
  order by r.created_at desc;
$$;

drop function if exists public.list_my_conversations();
create function public.list_my_conversations()
returns table (
  conversation_id uuid,
  other_user_id uuid,
  other_name text,
  other_avatar_path text,
  last_message text,
  last_message_at timestamptz,
  unread_count bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    c.id,
    other_profile.id,
    other_profile.display_name,
    other_profile.avatar_path,
    latest.body,
    latest.created_at,
    coalesce(unread.count, 0)
  from public.conversations c
  join public.conversation_participants mine
    on mine.conversation_id = c.id and mine.user_id = auth.uid()
  join public.profiles other_profile
    on other_profile.id = case
      when c.user_one = auth.uid() then c.user_two
      else c.user_one
    end
  left join lateral (
    select m.body, m.created_at
    from public.messages m
    where m.conversation_id = c.id
    order by m.created_at desc, m.id desc
    limit 1
  ) latest on true
  left join lateral (
    select count(*) as count
    from public.messages m
    where m.conversation_id = c.id
      and m.sender_id <> auth.uid()
      and m.created_at > mine.last_read_at
  ) unread on true
  where auth.uid() in (c.user_one, c.user_two)
  order by latest.created_at desc nulls last, c.updated_at desc;
$$;

revoke execute on function public.search_profiles(text) from public, anon;
revoke execute on function public.list_my_friend_requests() from public, anon;
revoke execute on function public.list_my_conversations() from public, anon;
grant execute on function public.search_profiles(text) to authenticated;
grant execute on function public.list_my_friend_requests() to authenticated;
grant execute on function public.list_my_conversations() to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'avatars',
  'avatars',
  true,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp']::text[]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Members can upload their own profile photos" on storage.objects;
create policy "Members can upload their own profile photos"
  on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "Members can delete their own profile photos" on storage.objects;
create policy "Members can delete their own profile photos"
  on storage.objects for delete to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
