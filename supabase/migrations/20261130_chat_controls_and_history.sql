alter table public.profiles
  add column if not exists bio text not null default '';

alter table public.profiles
  drop constraint if exists profiles_bio_length;
alter table public.profiles
  add constraint profiles_bio_length
  check (char_length(bio) <= 160);

update public.profiles p
set bio = left(coalesce(nullif(trim(u.raw_user_meta_data ->> 'bio'), ''), ''), 160)
from auth.users u
where u.id = p.id and p.bio = '';

alter table public.conversation_participants
  add column if not exists is_pinned boolean not null default false,
  add column if not exists is_archived boolean not null default false,
  add column if not exists is_muted boolean not null default false;

grant update (bio) on public.profiles to authenticated;
grant update (is_pinned, is_archived, is_muted) on public.conversation_participants to authenticated;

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
  unread_count bigint,
  is_pinned boolean,
  is_archived boolean,
  is_muted boolean,
  other_last_read_at timestamptz,
  my_last_read_at timestamptz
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
    coalesce(unread.count, 0),
    mine.is_pinned,
    mine.is_archived,
    mine.is_muted,
    theirs.last_read_at,
    mine.last_read_at
  from public.conversations c
  join public.conversation_participants mine
    on mine.conversation_id = c.id and mine.user_id = auth.uid()
  join public.conversation_participants theirs
    on theirs.conversation_id = c.id and theirs.user_id <> auth.uid()
  join public.profiles other_profile on other_profile.id = theirs.user_id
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
  order by mine.is_pinned desc, latest.created_at desc nulls last, c.updated_at desc;
$$;

revoke execute on function public.list_my_conversations() from public, anon;
grant execute on function public.list_my_conversations() to authenticated;
