alter table public.messages
  add column if not exists edited_at timestamptz,
  add column if not exists reply_to uuid,
  add column if not exists attachment_path text,
  add column if not exists attachment_name text,
  add column if not exists attachment_mime text,
  add column if not exists attachment_size integer;

alter table public.messages drop constraint if exists messages_body_check;
alter table public.messages
  add constraint messages_body_check
  check (
    (char_length(body) between 1 and 2000)
    or (char_length(body) = 0 and attachment_path is not null)
  );
alter table public.messages drop constraint if exists messages_attachment_metadata_check;
alter table public.messages
  add constraint messages_attachment_metadata_check
  check (
    (attachment_path is null and attachment_name is null and attachment_mime is null and attachment_size is null)
    or (
      attachment_path is not null
      and attachment_name is not null
      and char_length(attachment_name) between 1 and 255
      and attachment_mime is not null
      and attachment_size between 1 and 26214400
    )
  );

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'messages_reply_to_fkey'
      and conrelid = 'public.messages'::regclass
  ) then
    alter table public.messages
      add constraint messages_reply_to_fkey
      foreign key (reply_to) references public.messages(id) on delete set null;
  end if;
end
$$;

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
revoke execute on function public.ensure_reply_message_in_conversation() from public, anon, authenticated;

create table if not exists public.message_reactions (
  id uuid primary key default gen_random_uuid(),
  message_id uuid not null references public.messages(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  emoji text not null check (char_length(emoji) between 1 and 16),
  created_at timestamptz not null default now(),
  constraint message_reactions_unique unique (message_id, user_id, emoji)
);

create index if not exists message_reactions_message
  on public.message_reactions (message_id, created_at);

alter table public.message_reactions enable row level security;
revoke all on table public.message_reactions from public, anon, authenticated;
grant select, insert, delete on public.message_reactions to authenticated;
grant insert (conversation_id, sender_id, body, reply_to, attachment_path, attachment_name, attachment_mime, attachment_size)
  on public.messages to authenticated;
grant update (body, edited_at) on public.messages to authenticated;
grant delete on public.messages to authenticated;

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

do $$
begin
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
