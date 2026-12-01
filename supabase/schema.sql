create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 60),
  username text not null,
  avatar_path text,
  bio text not null default '',
  created_at timestamptz not null default now()
);
alter table public.profiles add column if not exists avatar_path text;
alter table public.profiles add column if not exists username text;
alter table public.profiles add column if not exists bio text not null default '';
alter table public.profiles drop constraint if exists profiles_bio_length;
alter table public.profiles
  add constraint profiles_bio_length check (char_length(bio) <= 160);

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

create table if not exists public.conversations (
  id uuid primary key default gen_random_uuid(),
  user_one uuid references public.profiles (id) on delete cascade,
  user_two uuid references public.profiles (id) on delete cascade,
  is_group boolean not null default false,
  group_name text,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint conversations_members_shape check (
    (is_group and user_one is null and user_two is null and group_name is not null and char_length(trim(group_name)) between 1 and 60)
    or (not is_group and user_one is not null and user_two is not null and user_one < user_two and group_name is null)
  ),
  constraint conversations_unique_pair unique (user_one, user_two)
);

create table if not exists public.conversation_participants (
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  last_read_at timestamptz not null default now(),
  is_manually_unread boolean not null default false,
  is_pinned boolean not null default false,
  is_archived boolean not null default false,
  is_muted boolean not null default false,
  is_admin boolean not null default false,
  primary key (conversation_id, user_id)
);
alter table public.conversation_participants
  add column if not exists is_manually_unread boolean not null default false,
  add column if not exists is_pinned boolean not null default false,
  add column if not exists is_archived boolean not null default false,
  add column if not exists is_muted boolean not null default false,
  add column if not exists is_admin boolean not null default false;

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

create table if not exists public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations (id) on delete cascade,
  sender_id uuid not null references public.profiles (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  edited_at timestamptz,
  reply_to uuid references public.messages (id) on delete set null,
  pinned_at timestamptz,
  forwarded_from uuid references public.messages (id) on delete set null,
  is_forwarded boolean not null default false,
  attachment_path text,
  attachment_name text,
  attachment_mime text,
  attachment_size integer,
  constraint messages_body_check check (
    (char_length(body) between 1 and 2000)
    or (char_length(body) = 0 and attachment_path is not null)
  ),
  constraint messages_attachment_metadata_check check (
    (attachment_path is null and attachment_name is null and attachment_mime is null and attachment_size is null)
    or (
      attachment_path is not null
      and attachment_name is not null
      and char_length(attachment_name) between 1 and 255
      and attachment_mime is not null
      and attachment_size between 1 and 26214400
    )
  )
);

create or replace function public.ensure_reply_message_in_conversation()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.reply_to is not null and not exists (
    select 1
    from public.messages parent
    where parent.id = new.reply_to
      and parent.conversation_id = new.conversation_id
  ) then
    raise exception 'Replies must reference a message in the same conversation';
  end if;
  return new;
end;
$$;

drop trigger if exists ensure_message_reply_conversation on public.messages;
create trigger ensure_message_reply_conversation
  before insert or update of reply_to, conversation_id on public.messages
  for each row execute procedure public.ensure_reply_message_in_conversation();

create or replace function public.ensure_forwarded_message_access()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.forwarded_from is not null then
    if not exists (
      select 1
      from public.messages source
      where source.id = new.forwarded_from
        and public.is_conversation_member(source.conversation_id)
    ) then
      raise exception 'You cannot forward a message you cannot access';
    end if;
    new.is_forwarded := true;
  end if;
  return new;
end;
$$;

drop trigger if exists ensure_forwarded_message_access_before_write on public.messages;
create trigger ensure_forwarded_message_access_before_write
  before insert or update of forwarded_from, conversation_id on public.messages
  for each row execute procedure public.ensure_forwarded_message_access();

create or replace function public.set_message_pinned(
  target_message_id uuid,
  should_pin boolean
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  target_conversation_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;

  select conversation_id into target_conversation_id
  from public.messages
  where id = target_message_id;

  if target_conversation_id is null
    or not public.is_conversation_member(target_conversation_id)
  then
    raise exception 'You cannot pin a message in this conversation';
  end if;

  update public.messages
  set pinned_at = case
    when coalesce(should_pin, false) then coalesce(pinned_at, now())
    else null
  end
  where id = target_message_id;
end;
$$;

create table if not exists public.message_reactions (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.messages (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default now(),
  constraint message_reactions_unique unique (message_id, user_id, emoji)
);

create index if not exists messages_conversation_created
  on public.messages (conversation_id, created_at desc);
create index if not exists messages_pinned_conversation
  on public.messages (conversation_id, pinned_at desc)
  where pinned_at is not null;
create index if not exists message_reactions_message
  on public.message_reactions (message_id, created_at);
create index if not exists conversation_participants_user
  on public.conversation_participants (user_id, conversation_id);
create unique index if not exists friend_requests_pending_pair_unique
  on public.friend_requests (least(sender_id, recipient_id), greatest(sender_id, recipient_id))
  where status = 'pending';
create index if not exists friend_requests_recipient_pending
  on public.friend_requests (recipient_id, created_at desc)
  where status = 'pending';

alter table public.profiles enable row level security;
alter table public.conversations enable row level security;
alter table public.conversation_participants enable row level security;
alter table public.friend_requests enable row level security;
alter table public.messages enable row level security;
alter table public.message_reactions enable row level security;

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

drop trigger if exists create_profile_after_signup on auth.users;
create trigger create_profile_after_signup
  after insert on auth.users
  for each row execute procedure public.create_profile_for_new_user();

drop trigger if exists sync_profile_after_auth_update on auth.users;
create trigger sync_profile_after_auth_update
  after update of raw_user_meta_data on auth.users
  for each row
  when (new.raw_user_meta_data is distinct from old.raw_user_meta_data)
  execute procedure public.sync_profile_from_auth_user();

insert into public.profiles (id, display_name, username)
select
  u.id,
  coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'display_name'), ''),
    split_part(coalesce(u.email, 'member'), '@', 1)
  ),
  lower(coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'username'), ''),
    'user_' || replace(u.id::text, '-', '')
  ))
from auth.users u
on conflict (id) do nothing;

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

create or replace function public.is_conversation_topic_member()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case
    when realtime.topic() ~ '^conversation:[0-9a-fA-F-]{36}$'
      then public.is_conversation_member(split_part(realtime.topic(), ':', 2)::uuid)
    when realtime.topic() ~ '^inbox:[0-9a-fA-F-]{36}$'
      then split_part(realtime.topic(), ':', 2)::uuid = auth.uid()
    else false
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

grant usage on schema public to authenticated;
grant usage on schema realtime to authenticated;
grant select on public.profiles, public.conversations, public.conversation_participants, public.messages to authenticated;
revoke all on table public.friend_requests from public, anon, authenticated;
grant select on public.friend_requests to authenticated;
grant update (display_name, username, avatar_path, bio) on public.profiles to authenticated;
grant update (last_read_at, is_manually_unread, is_pinned, is_archived, is_muted) on public.conversation_participants to authenticated;
grant insert (conversation_id, sender_id, body, reply_to, attachment_path, attachment_name, attachment_mime, attachment_size, forwarded_from)
  on public.messages to authenticated;
grant update (body, edited_at) on public.messages to authenticated;
grant delete on public.messages to authenticated;
revoke all on table public.message_reactions from public, anon, authenticated;
grant select, insert, delete on public.message_reactions to authenticated;
revoke execute on function public.ensure_reply_message_in_conversation() from public, anon, authenticated;
revoke execute on function public.ensure_forwarded_message_access() from public, anon, authenticated;
revoke execute on function public.set_message_pinned(uuid, boolean) from public, anon;
revoke execute on function public.create_profile_for_new_user() from public, anon, authenticated;
revoke execute on function public.sync_profile_from_auth_user() from public, anon, authenticated;
revoke execute on function public.is_conversation_member(uuid) from public, anon;
revoke execute on function public.is_conversation_topic_member() from public, anon;
revoke execute on function public.search_profiles(text) from public, anon;
revoke execute on function public.start_direct_conversation(uuid) from public, anon;
revoke execute on function public.create_group_conversation(text, uuid[]) from public, anon;
revoke execute on function public.leave_group_conversation(uuid) from public, anon;
revoke execute on function public.send_friend_request(uuid) from public, anon;
revoke execute on function public.list_my_friend_requests() from public, anon;
revoke execute on function public.respond_to_friend_request(uuid, boolean) from public, anon;
revoke execute on function public.list_my_conversations() from public, anon;
grant execute on function public.is_conversation_member(uuid) to authenticated;
grant execute on function public.set_message_pinned(uuid, boolean) to authenticated;
grant execute on function public.is_conversation_topic_member() to authenticated;
grant execute on function public.search_profiles(text) to authenticated;
grant execute on function public.start_direct_conversation(uuid) to authenticated;
grant execute on function public.create_group_conversation(text, uuid[]) to authenticated;
grant execute on function public.leave_group_conversation(uuid) to authenticated;
grant execute on function public.send_friend_request(uuid) to authenticated;
grant execute on function public.list_my_friend_requests() to authenticated;
grant execute on function public.respond_to_friend_request(uuid, boolean) to authenticated;
grant execute on function public.list_my_conversations() to authenticated;
revoke all on table realtime.messages from public, anon;
grant select, insert on table realtime.messages to authenticated;

drop policy if exists "Authenticated members can view profiles" on public.profiles;
create policy "Authenticated members can view profiles"
  on public.profiles for select to authenticated using (true);

drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
  on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "Conversation members can view conversations" on public.conversations;
create policy "Conversation members can view conversations"
  on public.conversations for select to authenticated
  using (public.is_conversation_member(id));

drop policy if exists "Users can view their own conversation membership" on public.conversation_participants;
create policy "Users can view their own conversation membership"
  on public.conversation_participants for select to authenticated
  using (user_id = auth.uid() and public.is_conversation_member(conversation_id));

drop policy if exists "Users can update their own read marker" on public.conversation_participants;
create policy "Users can update their own read marker"
  on public.conversation_participants for update to authenticated
  using (user_id = auth.uid() and public.is_conversation_member(conversation_id))
  with check (user_id = auth.uid() and public.is_conversation_member(conversation_id));

drop policy if exists "Users can view their own friend requests" on public.friend_requests;
create policy "Users can view their own friend requests"
  on public.friend_requests for select to authenticated
  using (sender_id = auth.uid() or recipient_id = auth.uid());

drop policy if exists "Conversation members can view messages" on public.messages;
create policy "Conversation members can view messages"
  on public.messages for select to authenticated
  using (public.is_conversation_member(conversation_id));

drop policy if exists "Conversation members can send messages as themselves" on public.messages;
create policy "Conversation members can send messages as themselves"
  on public.messages for insert to authenticated
  with check (
    sender_id = auth.uid()
    and public.is_conversation_member(conversation_id)
    and (
      attachment_path is null
      or attachment_path like conversation_id::text || '/' || auth.uid()::text || '/%'
    )
  );

drop policy if exists "Members can edit their own messages" on public.messages;
create policy "Members can edit their own messages"
  on public.messages for update to authenticated
  using (sender_id = auth.uid() and public.is_conversation_member(conversation_id))
  with check (sender_id = auth.uid() and public.is_conversation_member(conversation_id));

drop policy if exists "Members can delete their own messages" on public.messages;
create policy "Members can delete their own messages"
  on public.messages for delete to authenticated
  using (sender_id = auth.uid() and public.is_conversation_member(conversation_id));

drop policy if exists "Conversation members can view message reactions" on public.message_reactions;
create policy "Conversation members can view message reactions"
  on public.message_reactions for select to authenticated
  using (
    exists (
      select 1 from public.messages m
      where m.id = message_id and public.is_conversation_member(m.conversation_id)
    )
  );

drop policy if exists "Members can react to messages as themselves" on public.message_reactions;
create policy "Members can react to messages as themselves"
  on public.message_reactions for insert to authenticated
  with check (
    user_id = auth.uid()
    and exists (
      select 1 from public.messages m
      where m.id = message_id and public.is_conversation_member(m.conversation_id)
    )
  );

drop policy if exists "Members can remove their own reactions" on public.message_reactions;
create policy "Members can remove their own reactions"
  on public.message_reactions for delete to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.messages m
      where m.id = message_id and public.is_conversation_member(m.conversation_id)
    )
  );

drop policy if exists "Members can receive conversation realtime events" on realtime.messages;
create policy "Members can receive conversation realtime events"
  on realtime.messages for select to authenticated
  using (public.is_conversation_topic_member());

drop policy if exists "Members can send conversation realtime events" on realtime.messages;
create policy "Members can send conversation realtime events"
  on realtime.messages for insert to authenticated
  with check (public.is_conversation_topic_member());

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'messages'
  ) then
    alter publication supabase_realtime add table public.messages;
  end if;
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'friend_requests'
  ) then
    alter publication supabase_realtime add table public.friend_requests;
  end if;
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'message_reactions'
  ) then
    alter publication supabase_realtime add table public.message_reactions;
  end if;
end
$$;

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

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'chat-attachments',
  'chat-attachments',
  false,
  26214400,
  array[
    'image/jpeg', 'image/png', 'image/webp', 'image/gif',
    'video/mp4', 'video/webm',
    'audio/mpeg', 'audio/mp4', 'audio/ogg', 'audio/wav', 'audio/webm',
    'application/pdf', 'text/plain',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  ]::text[]
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Conversation members can view attachments" on storage.objects;
create policy "Conversation members can view attachments"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'chat-attachments'
    and case
      when (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );

drop policy if exists "Members can upload attachments to their conversations" on storage.objects;
create policy "Members can upload attachments to their conversations"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[2] = auth.uid()::text
    and case
      when (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );

drop policy if exists "Members can delete their own conversation attachments" on storage.objects;
create policy "Members can delete their own conversation attachments"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'chat-attachments'
    and (storage.foldername(name))[2] = auth.uid()::text
    and case
      when (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then public.is_conversation_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );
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

alter table public.conversations
  add column if not exists group_avatar_path text;

alter table public.user_reports
  add column if not exists status text not null default 'open'
    check (status in ('open', 'in_review', 'resolved', 'dismissed')),
  add column if not exists reviewed_at timestamptz;

create index if not exists user_reports_status_created
  on public.user_reports (status, created_at desc);

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  actor_id uuid references public.profiles(id) on delete set null,
  actor_name text not null,
  conversation_id uuid references public.conversations(id) on delete cascade,
  message_id uuid references public.messages(id) on delete cascade,
  type text not null check (type in ('message')),
  body text not null default '',
  created_at timestamptz not null default now(),
  read_at timestamptz,
  constraint notifications_message_recipient_unique unique (recipient_id, message_id, type)
);

alter table public.notifications enable row level security;
revoke all on public.notifications from public, anon, authenticated;
grant select on public.notifications to authenticated;
grant update (read_at) on public.notifications to authenticated;
drop policy if exists "Members can view their own notifications" on public.notifications;
create policy "Members can view their own notifications"
  on public.notifications for select to authenticated
  using (recipient_id = auth.uid());
drop policy if exists "Members can mark their own notifications read" on public.notifications;
create policy "Members can mark their own notifications read"
  on public.notifications for update to authenticated
  using (recipient_id = auth.uid())
  with check (recipient_id = auth.uid());
create index if not exists notifications_recipient_unread
  on public.notifications (recipient_id, created_at desc)
  where read_at is null;

create or replace function public.create_message_notifications()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.notifications (
    recipient_id, actor_id, actor_name, conversation_id, message_id, type, body
  )
  select cp.user_id, new.sender_id, p.display_name, new.conversation_id, new.id, 'message',
    left(coalesce(nullif(new.body, ''), new.attachment_name, 'Sent an attachment'), 240)
  from public.conversation_participants cp
  left join public.profiles p on p.id = new.sender_id
  where cp.conversation_id = new.conversation_id
    and cp.user_id <> new.sender_id
    and not cp.is_muted
  on conflict (recipient_id, message_id, type) do nothing;
  return new;
end;
$$;

drop trigger if exists create_message_notifications_after_insert on public.messages;
create trigger create_message_notifications_after_insert
  after insert on public.messages
  for each row execute procedure public.create_message_notifications();

create table if not exists public.user_presence (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  last_seen_at timestamptz not null default now(),
  show_last_seen boolean not null default true
);

alter table public.user_presence enable row level security;
revoke all on public.user_presence from public, anon, authenticated;
grant select on public.user_presence to authenticated;
drop policy if exists "Members can view shared last-seen status" on public.user_presence;
create policy "Members can view shared last-seen status"
  on public.user_presence for select to authenticated
  using (
    user_id = auth.uid()
    or (
      show_last_seen
      and (
        exists (
          select 1 from public.friend_requests r
          where r.status = 'accepted'
            and ((r.sender_id = auth.uid() and r.recipient_id = user_presence.user_id)
              or (r.sender_id = user_presence.user_id and r.recipient_id = auth.uid()))
        )
        or exists (
          select 1 from public.conversation_participants mine
          join public.conversation_participants peer using (conversation_id)
          join public.conversations c on c.id = mine.conversation_id
          where mine.user_id = auth.uid()
            and peer.user_id = user_presence.user_id
            and c.is_group
        )
      )
      and not exists (
        select 1 from public.user_blocks b
        where (b.blocker_id = auth.uid() and b.blocked_id = user_presence.user_id)
           or (b.blocker_id = user_presence.user_id and b.blocked_id = auth.uid())
      )
    )
  );

create or replace function public.update_my_presence()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  insert into public.user_presence (user_id, last_seen_at)
  values (auth.uid(), now())
  on conflict (user_id) do update set last_seen_at = excluded.last_seen_at;
end;
$$;

create or replace function public.mark_conversation_delivered(target_conversation_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  if not exists (
    select 1
    from public.conversation_participants
    where conversation_id = target_conversation_id
      and user_id = auth.uid()
  ) then
    raise exception 'Conversation access denied';
  end if;
  update public.messages
  set delivered_at = now()
  where conversation_id = target_conversation_id
    and sender_id <> auth.uid()
    and delivered_at is null;
end;
$$;

create or replace function public.set_last_seen_visibility(show_status boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null then
    raise exception 'Authentication required';
  end if;
  insert into public.user_presence (user_id, show_last_seen)
  values (auth.uid(), coalesce(show_status, true))
  on conflict (user_id) do update set show_last_seen = excluded.show_last_seen;
end;
$$;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'notifications'
  ) then
    alter publication supabase_realtime add table public.notifications;
  end if;
end
$$;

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

create or replace function public.search_messages(
  target_conversation_id uuid,
  search_term text,
  result_limit integer default 100
)
returns setof public.messages
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  normalized_term text := trim(coalesce(search_term, ''));
begin
  if auth.uid() is null or not public.is_conversation_member(target_conversation_id) then
    raise exception 'You cannot search this conversation';
  end if;
  if char_length(normalized_term) not between 2 and 200 then
    raise exception 'Search terms must be between 2 and 200 characters';
  end if;
  return query
    select m.*
    from public.messages m
    where m.conversation_id = target_conversation_id
      and (
        m.body ilike '%' || replace(replace(replace(normalized_term, '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
        or coalesce(m.attachment_name, '') ilike '%' || replace(replace(replace(normalized_term, '\', '\\'), '%', '\%'), '_', '\_') || '%'
        escape '\'
      )
    order by m.created_at desc, m.id desc
    limit greatest(1, least(coalesce(result_limit, 100), 100));
end;
$$;

create or replace function public.send_call_signal(
  target_conversation_id uuid,
  target_user_id uuid,
  signal_payload jsonb
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  signal_type text := signal_payload ->> 'type';
begin
  if auth.uid() is null
    or target_user_id is null
    or target_user_id = auth.uid()
    or not public.is_conversation_member(target_conversation_id)
    or not exists (
      select 1
      from public.conversation_participants target_member
      join public.conversations c on c.id = target_member.conversation_id
      where target_member.conversation_id = target_conversation_id
        and target_member.user_id = target_user_id
        and (
          c.is_group
          or not exists (
            select 1 from public.user_blocks b
            where (b.blocker_id = auth.uid() and b.blocked_id = target_user_id)
               or (b.blocker_id = target_user_id and b.blocked_id = auth.uid())
          )
        )
    )
  then
    raise exception 'You are not allowed to signal this conversation member';
  end if;
  if signal_type is null or signal_type not in ('offer', 'answer', 'candidate', 'invite', 'accept', 'reject', 'hangup', 'cancel', 'busy', 'join', 'roster', 'leave') then
    raise exception 'Unsupported call signal';
  end if;
  if octet_length(coalesce(signal_payload, '{}'::jsonb)::text) > 65536 then
    raise exception 'Call signal is too large';
  end if;
  perform realtime.send(
    (signal_payload - 'conversation_id' - 'from_user_id' - 'to_user_id')
      || jsonb_build_object(
        'conversation_id', target_conversation_id,
        'from_user_id', auth.uid(),
        'to_user_id', target_user_id
      ),
    'call-signal',
    'inbox:' || target_user_id::text,
    true
  );
end;
$$;

create or replace function public.set_group_avatar(
  target_conversation_id uuid,
  target_avatar_path text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if auth.uid() is null
    or target_avatar_path is null
    or char_length(target_avatar_path) > 300
    or target_avatar_path not like target_conversation_id::text || '/groups/' || auth.uid()::text || '/%'
    or target_avatar_path like '%..%'
  then
    raise exception 'Invalid group photo path';
  end if;
  update public.conversations c
  set group_avatar_path = target_avatar_path, updated_at = now()
  where c.id = target_conversation_id
    and c.is_group
    and exists (
      select 1 from public.conversation_participants cp
      where cp.conversation_id = c.id
        and cp.user_id = auth.uid()
        and cp.is_admin
    );
  if not found then
    raise exception 'Only group admins can change the group photo';
  end if;
end;
$$;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'group-avatars',
  'group-avatars',
  true,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp']::text[]
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Group admins can upload group photos" on storage.objects;
create policy "Group admins can upload group photos"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'group-avatars'
    and (storage.foldername(name))[2] = 'groups'
    and (storage.foldername(name))[3] = auth.uid()::text
    and case
      when (storage.foldername(name))[1] ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then exists (
          select 1 from public.conversation_participants cp
          join public.conversations c on c.id = cp.conversation_id
          where cp.conversation_id = ((storage.foldername(name))[1])::uuid
            and cp.user_id = auth.uid()
            and cp.is_admin
            and c.is_group
        )
      else false
    end
  );

drop policy if exists "Group members can delete group photos" on storage.objects;
create policy "Group members can delete group photos"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'group-avatars'
    and (storage.foldername(name))[2] = 'groups'
    and (storage.foldername(name))[3] = auth.uid()::text
  );

create or replace function public.list_user_reports()
returns table (
  report_id uuid,
  reporter_id uuid,
  reporter_name text,
  reported_id uuid,
  reported_name text,
  category text,
  details text,
  status text,
  created_at timestamptz,
  reviewed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'admin' then
    raise exception 'Administrator access required';
  end if;
  return query
    select r.id, r.reporter_id, reporter.display_name, r.reported_id,
      reported.display_name, r.category, r.details, r.status, r.created_at, r.reviewed_at
    from public.user_reports r
    join public.profiles reporter on reporter.id = r.reporter_id
    join public.profiles reported on reported.id = r.reported_id
    order by (r.status = 'open') desc, r.created_at desc
    limit 200;
end;
$$;

create or replace function public.can_review_reports()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') = 'admin';
$$;

create or replace function public.update_user_report(
  target_report_id uuid,
  target_status text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '') <> 'admin' then
    raise exception 'Administrator access required';
  end if;
  if target_status not in ('open', 'in_review', 'resolved', 'dismissed') then
    raise exception 'Choose a valid report status';
  end if;
  update public.user_reports
  set status = target_status,
      reviewed_at = case when target_status = 'open' then null else now() end
  where id = target_report_id;
  if not found then
    raise exception 'That report could not be found';
  end if;
end;
$$;

revoke execute on function public.search_messages(uuid, text, integer) from public, anon;
revoke execute on function public.update_my_presence() from public, anon;
revoke execute on function public.mark_conversation_delivered(uuid) from public, anon;
revoke execute on function public.set_last_seen_visibility(boolean) from public, anon;
revoke execute on function public.send_call_signal(uuid, uuid, jsonb) from public, anon;
revoke execute on function public.set_group_avatar(uuid, text) from public, anon;
revoke execute on function public.list_user_reports() from public, anon;
revoke execute on function public.can_review_reports() from public, anon;
revoke execute on function public.update_user_report(uuid, text) from public, anon;
grant execute on function public.search_messages(uuid, text, integer) to authenticated;
grant execute on function public.update_my_presence() to authenticated;
grant execute on function public.mark_conversation_delivered(uuid) to authenticated;
grant execute on function public.set_last_seen_visibility(boolean) to authenticated;
grant execute on function public.send_call_signal(uuid, uuid, jsonb) to authenticated;
grant execute on function public.set_group_avatar(uuid, text) to authenticated;
grant execute on function public.list_user_reports() to authenticated;
grant execute on function public.can_review_reports() to authenticated;
grant execute on function public.update_user_report(uuid, text) to authenticated;
