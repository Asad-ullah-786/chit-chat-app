create table if not exists public.friend_requests (
  id uuid primary key default gen_random_uuid(),
  sender_id uuid not null references public.profiles (id) on delete cascade,
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'declined')),
  created_at timestamptz not null default now(),
  responded_at timestamptz,
  constraint friend_requests_distinct_users check (sender_id <> recipient_id),
  constraint friend_requests_unique_direction unique (sender_id, recipient_id)
);

create unique index if not exists friend_requests_pending_pair_unique
  on public.friend_requests (least(sender_id, recipient_id), greatest(sender_id, recipient_id))
  where status = 'pending';
create index if not exists friend_requests_recipient_pending
  on public.friend_requests (recipient_id, created_at desc)
  where status = 'pending';

alter table public.friend_requests enable row level security;
revoke all on table public.friend_requests from public, anon, authenticated;
grant select on public.friend_requests to authenticated;

create or replace function public.start_direct_conversation(target_user_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  first_user uuid;
  second_user uuid;
  new_conversation_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if target_user_id is null or target_user_id = auth.uid() then
    raise exception 'Choose another ChitChat member';
  end if;
  if not exists (select 1 from public.profiles p where p.id = target_user_id) then
    raise exception 'That ChitChat member could not be found';
  end if;
  if not exists (
    select 1
    from public.friend_requests r
    where r.status = 'accepted'
      and ((r.sender_id = auth.uid() and r.recipient_id = target_user_id)
        or (r.sender_id = target_user_id and r.recipient_id = auth.uid()))
  ) and not exists (
    select 1
    from public.conversations c
    where c.user_one = least(auth.uid(), target_user_id)
      and c.user_two = greatest(auth.uid(), target_user_id)
  ) then
    raise exception 'Accept a friend request before starting this conversation';
  end if;

  first_user := least(auth.uid(), target_user_id);
  second_user := greatest(auth.uid(), target_user_id);
  insert into public.conversations (user_one, user_two)
  values (first_user, second_user)
  on conflict (user_one, user_two)
  do update set updated_at = now()
  returning id into new_conversation_id;

  insert into public.conversation_participants (conversation_id, user_id)
  values (new_conversation_id, first_user), (new_conversation_id, second_user)
  on conflict (conversation_id, user_id) do nothing;

  return new_conversation_id;
end;
$$;

create or replace function public.send_friend_request(target_user_id uuid)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  requesting_user uuid := auth.uid();
  existing_request_id uuid;
  existing_status text;
begin
  if requesting_user is null then
    raise exception 'Authentication required';
  end if;
  if target_user_id is null or target_user_id = requesting_user then
    raise exception 'Choose another ChitChat member';
  end if;
  if not exists (select 1 from public.profiles p where p.id = target_user_id) then
    raise exception 'That ChitChat member could not be found';
  end if;
  perform pg_advisory_xact_lock(
    hashtext(least(requesting_user, target_user_id)::text),
    hashtext(greatest(requesting_user, target_user_id)::text)
  );
  if exists (
    select 1
    from public.conversations c
    where c.user_one = least(requesting_user, target_user_id)
      and c.user_two = greatest(requesting_user, target_user_id)
  ) or exists (
    select 1
    from public.friend_requests r
    where r.status = 'accepted'
      and ((r.sender_id = requesting_user and r.recipient_id = target_user_id)
        or (r.sender_id = target_user_id and r.recipient_id = requesting_user))
  ) then
    return 'accepted';
  end if;

  select r.id
  into existing_request_id
  from public.friend_requests r
  where r.sender_id = target_user_id
    and r.recipient_id = requesting_user
    and r.status = 'pending'
  for update;
  if found then
    update public.friend_requests
    set status = 'accepted', responded_at = now()
    where id = existing_request_id;
    perform public.start_direct_conversation(target_user_id);
    return 'accepted';
  end if;

  select r.id, r.status
  into existing_request_id, existing_status
  from public.friend_requests r
  where r.sender_id = requesting_user
    and r.recipient_id = target_user_id
  for update;
  if found then
    if existing_status = 'accepted' then
      return 'accepted';
    end if;
    if existing_status = 'pending' then
      return 'pending';
    end if;
    update public.friend_requests
    set status = 'pending', created_at = now(), responded_at = null
    where id = existing_request_id;
    return 'pending';
  end if;

  insert into public.friend_requests (sender_id, recipient_id)
  values (requesting_user, target_user_id);
  return 'pending';
end;
$$;

create or replace function public.list_my_friend_requests()
returns table (
  request_id uuid,
  other_user_id uuid,
  other_name text,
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

create or replace function public.respond_to_friend_request(request_id uuid, accept_request boolean)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  request_row public.friend_requests%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if accept_request is null then
    raise exception 'Choose whether to accept the friend request';
  end if;

  select r.*
  into request_row
  from public.friend_requests r
  where r.id = request_id
  for update;
  if not found or request_row.recipient_id <> auth.uid() then
    raise exception 'That friend request could not be found';
  end if;
  if request_row.status <> 'pending' then
    raise exception 'That friend request has already been handled';
  end if;

  update public.friend_requests
  set status = case when accept_request then 'accepted' else 'declined' end,
      responded_at = now()
  where id = request_id;

  if accept_request then
    return public.start_direct_conversation(request_row.sender_id);
  end if;
  return null;
end;
$$;

revoke execute on function public.start_direct_conversation(uuid) from public, anon;
revoke execute on function public.send_friend_request(uuid) from public, anon;
revoke execute on function public.list_my_friend_requests() from public, anon;
revoke execute on function public.respond_to_friend_request(uuid, boolean) from public, anon;
grant execute on function public.start_direct_conversation(uuid) to authenticated;
grant execute on function public.send_friend_request(uuid) to authenticated;
grant execute on function public.list_my_friend_requests() to authenticated;
grant execute on function public.respond_to_friend_request(uuid, boolean) to authenticated;

drop policy if exists "Users can view their own friend requests" on public.friend_requests;
create policy "Users can view their own friend requests"
  on public.friend_requests for select to authenticated
  using (sender_id = auth.uid() or recipient_id = auth.uid());

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'friend_requests'
  ) then
    alter publication supabase_realtime add table public.friend_requests;
  end if;
end
$$;
