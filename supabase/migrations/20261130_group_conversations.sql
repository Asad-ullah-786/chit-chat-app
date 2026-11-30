alter table public.conversations
  alter column user_one drop not null,
  alter column user_two drop not null,
  add column if not exists is_group boolean not null default false,
  add column if not exists group_name text,
  add column if not exists created_by uuid references public.profiles(id) on delete set null;

alter table public.conversations drop constraint if exists conversations_distinct_users;
alter table public.conversations drop constraint if exists conversations_members_shape;
alter table public.conversations
  add constraint conversations_members_shape check (
    (is_group and user_one is null and user_two is null and group_name is not null and char_length(trim(group_name)) between 1 and 60)
    or (not is_group and user_one is not null and user_two is not null and user_one < user_two and group_name is null)
  );

alter table public.conversation_participants
  add column if not exists is_admin boolean not null default false;

create or replace function public.is_conversation_member(target_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.conversation_participants cp
    where cp.conversation_id = target_conversation_id
      and cp.user_id = auth.uid()
  );
$$;

create or replace function public.create_group_conversation(target_name text, target_user_ids uuid[])
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  requesting_user uuid := auth.uid();
  member_ids uuid[];
  new_conversation_id uuid;
begin
  if requesting_user is null then
    raise exception 'Authentication required';
  end if;
  if char_length(trim(coalesce(target_name, ''))) not between 1 and 60 then
    raise exception 'Group names must be between 1 and 60 characters';
  end if;

  select coalesce(array_agg(distinct member_id), array[]::uuid[])
  into member_ids
  from unnest(coalesce(target_user_ids, array[]::uuid[])) as requested(member_id)
  where member_id is not null and member_id <> requesting_user;

  if cardinality(member_ids) < 2 or cardinality(member_ids) > 49 then
    raise exception 'Choose between 2 and 49 friends for a group';
  end if;
  if exists (
    select 1
    from unnest(member_ids) as requested(member_id)
    where not exists (select 1 from public.profiles p where p.id = requested.member_id)
  ) then
    raise exception 'One or more selected members could not be found';
  end if;
  if exists (
    select 1
    from unnest(member_ids) as requested(member_id)
    where not exists (
      select 1
      from public.friend_requests r
      where r.status = 'accepted'
        and (
          (r.sender_id = requesting_user and r.recipient_id = requested.member_id)
          or (r.sender_id = requested.member_id and r.recipient_id = requesting_user)
        )
    )
  ) then
    raise exception 'Groups can only include accepted friends';
  end if;

  insert into public.conversations (is_group, group_name, created_by)
  values (true, trim(target_name), requesting_user)
  returning id into new_conversation_id;

  insert into public.conversation_participants (conversation_id, user_id, is_admin)
  values (new_conversation_id, requesting_user, true);

  insert into public.conversation_participants (conversation_id, user_id)
  select new_conversation_id, member_id
  from unnest(member_ids) as requested(member_id);

  return new_conversation_id;
end;
$$;

create or replace function public.leave_group_conversation(target_conversation_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  leaving_member_is_admin boolean;
  replacement_admin uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not exists (
    select 1 from public.conversations c
    where c.id = target_conversation_id and c.is_group
  ) then
    raise exception 'That group could not be found';
  end if;

  select cp.is_admin
  into leaving_member_is_admin
  from public.conversation_participants cp
  where cp.conversation_id = target_conversation_id
    and cp.user_id = auth.uid()
  for update;
  if not found then
    raise exception 'You are not a member of this group';
  end if;
  if not exists (
    select 1 from public.conversation_participants cp
    where cp.conversation_id = target_conversation_id
      and cp.user_id <> auth.uid()
  ) then
    raise exception 'The last group member cannot leave yet';
  end if;

  if leaving_member_is_admin then
    select cp.user_id into replacement_admin
    from public.conversation_participants cp
    where cp.conversation_id = target_conversation_id
      and cp.user_id <> auth.uid()
    order by cp.user_id
    limit 1;
    update public.conversation_participants
    set is_admin = true
    where conversation_id = target_conversation_id and user_id = replacement_admin;
  end if;

  delete from public.conversation_participants
  where conversation_id = target_conversation_id and user_id = auth.uid();
end;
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
    case when c.is_group then null else other_profile.avatar_path end,
    latest.body,
    latest.created_at,
    coalesce(unread.count, 0),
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

revoke execute on function public.create_group_conversation(text, uuid[]) from public, anon;
grant execute on function public.create_group_conversation(text, uuid[]) to authenticated;
revoke execute on function public.leave_group_conversation(uuid) from public, anon;
grant execute on function public.leave_group_conversation(uuid) to authenticated;
revoke execute on function public.list_my_conversations() from public, anon;
grant execute on function public.list_my_conversations() to authenticated;
revoke execute on function public.is_conversation_member(uuid) from public, anon;
grant execute on function public.is_conversation_member(uuid) to authenticated;

