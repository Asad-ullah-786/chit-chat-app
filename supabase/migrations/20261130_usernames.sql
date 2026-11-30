alter table public.profiles add column if not exists username text;

do $$
declare
  profile_row record;
  base_username text;
  candidate text;
  suffix_number integer;
begin
  for profile_row in
    select id, display_name
    from public.profiles
    where username is null or username !~ '^[a-z0-9][a-z0-9_]{2,39}$'
    order by id
  loop
    base_username := trim(both '_' from lower(regexp_replace(
      coalesce(profile_row.display_name, ''),
      '[^a-zA-Z0-9]+',
      '_',
      'g'
    )));
    if base_username = '' then
      base_username := 'member';
    end if;
    candidate := left(base_username, 15) || '_' || right(replace(profile_row.id::text, '-', ''), 8);
    suffix_number := 1;

    while exists (
      select 1
      from public.profiles existing_profile
      where existing_profile.id <> profile_row.id
        and lower(existing_profile.username) = candidate
    ) loop
      suffix_number := suffix_number + 1;
      candidate := left(base_username, 14 - char_length(suffix_number::text))
        || '_' || right(replace(profile_row.id::text, '-', ''), 8)
        || suffix_number::text;
    end loop;

    update public.profiles
    set username = candidate
    where id = profile_row.id;
  end loop;
end;
$$;

alter table public.profiles alter column username set not null;
alter table public.profiles drop constraint if exists profiles_username_format;
alter table public.profiles
  add constraint profiles_username_format
  check (username ~ '^[a-z0-9][a-z0-9_]{2,39}$');
create unique index if not exists profiles_username_unique
  on public.profiles (lower(username));

create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  profile_username text;
begin
  profile_username := lower(trim(new.raw_user_meta_data ->> 'username'));
  if profile_username is null or profile_username = '' then
    profile_username := 'user_' || replace(new.id::text, '-', '');
  end if;

  insert into public.profiles (id, display_name, username, avatar_path)
  values (
    new.id,
    coalesce(
      nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
      split_part(coalesce(new.email, 'member'), '@', 1)
    ),
    profile_username,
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

drop function if exists public.search_profiles(text);
create function public.search_profiles(search_term text)
returns table (id uuid, display_name text, username text, avatar_path text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  normalized_search text := lower(regexp_replace(trim(coalesce(search_term, '')), '^@+', ''));
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if char_length(trim(coalesce(search_term, ''))) < 2 then
    return;
  end if;

  return query
    select p.id, p.display_name, p.username, p.avatar_path
    from public.profiles p
    where p.id <> auth.uid()
      and (
        p.username like normalized_search || '%'
        or (
          left(trim(coalesce(search_term, '')), 1) <> '@'
          and p.display_name ilike '%' || trim(search_term) || '%'
        )
      )
    order by (p.username = normalized_search) desc, p.username
    limit 30;
end;
$$;

drop function if exists public.list_my_friend_requests();
create function public.list_my_friend_requests()
returns table (
  request_id uuid,
  other_user_id uuid,
  other_name text,
  other_username text,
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
    other_profile.username,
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
  other_username text,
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
    other_profile.username,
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

revoke execute on function public.create_profile_for_new_user() from public, anon, authenticated;
revoke execute on function public.search_profiles(text) from public, anon;
revoke execute on function public.list_my_friend_requests() from public, anon;
revoke execute on function public.list_my_conversations() from public, anon;
grant execute on function public.search_profiles(text) to authenticated;
grant execute on function public.list_my_friend_requests() to authenticated;
grant execute on function public.list_my_conversations() to authenticated;
grant update (display_name, username, avatar_path) on public.profiles to authenticated;
