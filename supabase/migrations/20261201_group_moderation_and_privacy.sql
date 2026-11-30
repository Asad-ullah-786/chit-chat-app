create table if not exists public.user_blocks (
  blocker_id uuid not null references public.profiles(id) on delete cascade,
  blocked_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  constraint user_blocks_distinct_users check (blocker_id <> blocked_id)
);

alter table public.user_blocks enable row level security;
revoke all on public.user_blocks from public, anon, authenticated;
grant select on public.user_blocks to authenticated;
drop policy if exists "Users can view their own blocks" on public.user_blocks;
create policy "Users can view their own blocks"
  on public.user_blocks for select to authenticated
  using (blocker_id = auth.uid() or blocked_id = auth.uid());

create table if not exists public.user_reports (
  id uuid primary key default gen_random_uuid(),
  reporter_id uuid not null references public.profiles(id) on delete cascade,
  reported_id uuid not null references public.profiles(id) on delete cascade,
  category text not null check (category in ('spam', 'harassment', 'inappropriate', 'other')),
  details text not null default '' check (char_length(details) <= 500),
  created_at timestamptz not null default now(),
  constraint user_reports_distinct_users check (reporter_id <> reported_id)
);
alter table public.user_reports enable row level security;
revoke all on public.user_reports from public, anon, authenticated;

create or replace function public.is_conversation_member(target_conversation_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.conversation_participants mine
    join public.conversations c on c.id = mine.conversation_id
    where mine.conversation_id = target_conversation_id
      and mine.user_id = auth.uid()
      and (
        c.is_group
        or not exists (
          select 1
          from public.user_blocks b
          join public.conversation_participants peer
            on peer.conversation_id = c.id and peer.user_id <> auth.uid()
          where (b.blocker_id = auth.uid() and b.blocked_id = peer.user_id)
             or (b.blocked_id = auth.uid() and b.blocker_id = peer.user_id)
        )
      )
  );
$$;

create or replace function public.block_user(target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null or target_user_id is null or target_user_id = auth.uid() then
    raise exception 'Choose another ChitChat member to block';
  end if;
  if not exists (select 1 from public.profiles p where p.id = target_user_id) then
    raise exception 'That ChitChat member could not be found';
  end if;
  insert into public.user_blocks (blocker_id, blocked_id)
  values (auth.uid(), target_user_id)
  on conflict do nothing;
end;
$$;

create or replace function public.unblock_user(target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  delete from public.user_blocks
  where blocker_id = auth.uid() and blocked_id = target_user_id;
end;
$$;

create or replace function public.report_user(
  target_user_id uuid,
  report_category text,
  report_details text default ''
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  report_id uuid;
begin
  if auth.uid() is null or target_user_id is null or target_user_id = auth.uid() then
    raise exception 'Choose another ChitChat member to report';
  end if;
  if report_category not in ('spam', 'harassment', 'inappropriate', 'other') then
    raise exception 'Choose a valid report category';
  end if;
  if not exists (
    select 1 from public.conversations c
    where not c.is_group
      and c.user_one = least(auth.uid(), target_user_id)
      and c.user_two = greatest(auth.uid(), target_user_id)
  ) then
    raise exception 'You can report members after opening a direct conversation';
  end if;
  insert into public.user_reports (reporter_id, reported_id, category, details)
  values (auth.uid(), target_user_id, report_category, left(coalesce(report_details, ''), 500))
  returning id into report_id;
  return report_id;
end;
$$;

create or replace function public.list_group_members(target_conversation_id uuid)
returns table (user_id uuid, display_name text, username text, avatar_path text, is_admin boolean)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.conversations c
    join public.conversation_participants mine on mine.conversation_id = c.id
    where c.id = target_conversation_id and c.is_group and mine.user_id = auth.uid()
  ) then
    raise exception 'You are not a member of this group';
  end if;
  return query
    select p.id, p.display_name, p.username, p.avatar_path, cp.is_admin
    from public.conversation_participants cp
    join public.profiles p on p.id = cp.user_id
    where cp.conversation_id = target_conversation_id
    order by cp.is_admin desc, p.display_name;
end;
$$;

create or replace function public.add_group_members(target_conversation_id uuid, target_user_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  member_ids uuid[];
  member_id uuid;
  current_count integer;
begin
  if not exists (
    select 1 from public.conversation_participants cp
    join public.conversations c on c.id = cp.conversation_id
    where cp.conversation_id = target_conversation_id and cp.user_id = auth.uid()
      and cp.is_admin and c.is_group
  ) then
    raise exception 'Only group admins can add members';
  end if;
  select coalesce(array_agg(distinct requested.user_id), array[]::uuid[])
  into member_ids
  from unnest(coalesce(target_user_ids, array[]::uuid[])) as requested(user_id)
  where requested.user_id is not null;
  select count(*) into current_count
  from public.conversation_participants cp where cp.conversation_id = target_conversation_id;
  if current_count + cardinality(array(
    select unnest(member_ids) except
    select cp.user_id from public.conversation_participants cp where cp.conversation_id = target_conversation_id
  )) > 50 then
    raise exception 'Groups can have up to 50 members';
  end if;
  foreach member_id in array member_ids loop
    if not exists (
      select 1 from public.friend_requests r
      where r.status = 'accepted'
        and ((r.sender_id = auth.uid() and r.recipient_id = member_id)
          or (r.sender_id = member_id and r.recipient_id = auth.uid()))
    ) then
      raise exception 'Groups can only include accepted friends';
    end if;
    insert into public.conversation_participants (conversation_id, user_id)
    values (target_conversation_id, member_id)
    on conflict do nothing;
  end loop;
end;
$$;

create or replace function public.remove_group_member(target_conversation_id uuid, target_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  removed_admin boolean;
  replacement_admin uuid;
begin
  if target_user_id = auth.uid() then
    raise exception 'Use Leave group to remove yourself';
  end if;
  if not exists (
    select 1 from public.conversation_participants cp
    join public.conversations c on c.id = cp.conversation_id
    where cp.conversation_id = target_conversation_id and cp.user_id = auth.uid()
      and cp.is_admin and c.is_group
  ) then
    raise exception 'Only group admins can remove members';
  end if;
  delete from public.conversation_participants
  where conversation_id = target_conversation_id and user_id = target_user_id
  returning is_admin into removed_admin;
  if not found then
    raise exception 'That member could not be found in this group';
  end if;
  if removed_admin and not exists (
    select 1 from public.conversation_participants cp
    where cp.conversation_id = target_conversation_id and cp.is_admin
  ) then
    select cp.user_id into replacement_admin
    from public.conversation_participants cp
    where cp.conversation_id = target_conversation_id
    order by cp.user_id
    limit 1;
    update public.conversation_participants
    set is_admin = true
    where conversation_id = target_conversation_id and user_id = replacement_admin;
  end if;
end;
$$;

create or replace function public.rename_group(target_conversation_id uuid, target_name text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if char_length(trim(coalesce(target_name, ''))) not between 1 and 60 then
    raise exception 'Group names must be between 1 and 60 characters';
  end if;
  update public.conversations c
  set group_name = trim(target_name), updated_at = now()
  where c.id = target_conversation_id and c.is_group
    and exists (
      select 1 from public.conversation_participants cp
      where cp.conversation_id = c.id and cp.user_id = auth.uid() and cp.is_admin
    );
  if not found then
    raise exception 'Only group admins can rename this group';
  end if;
end;
$$;

revoke execute on function public.block_user(uuid) from public, anon;
revoke execute on function public.unblock_user(uuid) from public, anon;
revoke execute on function public.report_user(uuid, text, text) from public, anon;
revoke execute on function public.list_group_members(uuid) from public, anon;
revoke execute on function public.add_group_members(uuid, uuid[]) from public, anon;
revoke execute on function public.remove_group_member(uuid, uuid) from public, anon;
revoke execute on function public.rename_group(uuid, text) from public, anon;
grant execute on function public.block_user(uuid) to authenticated;
grant execute on function public.unblock_user(uuid) to authenticated;
grant execute on function public.report_user(uuid, text, text) to authenticated;
grant execute on function public.list_group_members(uuid) to authenticated;
grant execute on function public.add_group_members(uuid, uuid[]) to authenticated;
grant execute on function public.remove_group_member(uuid, uuid) to authenticated;
grant execute on function public.rename_group(uuid, text) to authenticated;
