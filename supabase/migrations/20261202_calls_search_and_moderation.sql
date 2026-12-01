alter table public.conversations
  add column if not exists group_avatar_path text;

alter table public.messages
  add column if not exists delivered_at timestamptz;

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
    case when c.is_group then c.group_avatar_path else other_profile.avatar_path end,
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
revoke execute on function public.list_my_conversations() from public, anon;
revoke execute on function public.send_call_signal(uuid, uuid, jsonb) from public, anon;
revoke execute on function public.set_group_avatar(uuid, text) from public, anon;
revoke execute on function public.list_user_reports() from public, anon;
revoke execute on function public.can_review_reports() from public, anon;
revoke execute on function public.update_user_report(uuid, text) from public, anon;
grant execute on function public.search_messages(uuid, text, integer) to authenticated;
grant execute on function public.update_my_presence() to authenticated;
grant execute on function public.mark_conversation_delivered(uuid) to authenticated;
grant execute on function public.set_last_seen_visibility(boolean) to authenticated;
grant execute on function public.list_my_conversations() to authenticated;
grant execute on function public.send_call_signal(uuid, uuid, jsonb) to authenticated;
grant execute on function public.set_group_avatar(uuid, text) to authenticated;
grant execute on function public.list_user_reports() to authenticated;
grant execute on function public.can_review_reports() to authenticated;
grant execute on function public.update_user_report(uuid, text) to authenticated;
