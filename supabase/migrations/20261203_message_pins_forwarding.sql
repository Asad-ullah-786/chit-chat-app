begin;

alter table public.messages
  add column if not exists pinned_at timestamptz,
  add column if not exists forwarded_from uuid references public.messages(id) on delete set null,
  add column if not exists is_forwarded boolean not null default false;

create index if not exists messages_pinned_conversation
  on public.messages (conversation_id, pinned_at desc)
  where pinned_at is not null;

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
revoke execute on function public.ensure_forwarded_message_access() from public, anon, authenticated;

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

revoke execute on function public.set_message_pinned(uuid, boolean) from public, anon;
grant execute on function public.set_message_pinned(uuid, boolean) to authenticated;

grant insert (
  conversation_id, sender_id, body, reply_to, attachment_path,
  attachment_name, attachment_mime, attachment_size, forwarded_from
) on public.messages to authenticated;

commit;
