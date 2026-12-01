begin;

alter table public.conversation_participants
  add column if not exists is_manually_unread boolean not null default false;

create or replace function public.list_my_conversations()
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
  my_last_read_at timestamptz,
  is_group boolean,
  group_member_count bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    c.id,
    case when c.is_group then c.id else other_member.user_id end,
    case when c.is_group then c.group_name else other_profile.display_name end,
    case when c.is_group then null else other_profile.username end,
    case when c.is_group then c.group_avatar_path else other_profile.avatar_path end,
    latest.body,
    latest.created_at,
    greatest(coalesce(unread.count, 0), case when mine.is_manually_unread then 1 else 0 end),
    mine.is_pinned,
    mine.is_archived,
    mine.is_muted,
    case when c.is_group then null else other_member.last_read_at end,
    mine.last_read_at,
    c.is_group,
    case when c.is_group then member_count.count else 2 end
  from public.conversations c
  join public.conversation_participants mine
    on mine.conversation_id = c.id and mine.user_id = auth.uid()
  left join public.conversation_participants other_member
    on other_member.conversation_id = c.id and other_member.user_id <> auth.uid() and not c.is_group
  left join public.profiles other_profile on other_profile.id = other_member.user_id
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
  left join lateral (
    select count(*) as count
    from public.conversation_participants cp
    where cp.conversation_id = c.id
  ) member_count on c.is_group
  where mine.user_id = auth.uid()
  order by mine.is_pinned desc, latest.created_at desc nulls last, c.updated_at desc;
$$;

grant update (last_read_at, is_manually_unread, is_pinned, is_archived, is_muted)
  on public.conversation_participants to authenticated;

commit;
