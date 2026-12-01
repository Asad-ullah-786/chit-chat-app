# ChitChat

ChitChat is a responsive social messenger with Supabase Auth, a Postgres database, row-level security, and Realtime friend requests, messages, presence, and typing updates. Members can find each other by username, send friend requests, create and administer groups, block or report direct contacts, and search the complete history of a conversation (up to 100 matching results per query). The inbox can be organized by all, unread, group, or pinned conversations, with filters that work alongside search and archived chats; users can mark a conversation unread from its options menu. Chats support replies, forwarding (including private attachments), message pinning, message editing/deletion, emoji reactions, private photo/video/audio/document attachments up to 25 MB with upload progress, group photos, per-chat pin/archive/mute controls, sent/delivered/read indicators, a persistent notification inbox, browser notifications for messages and incoming calls while the app is open in a browser tab, optional message sounds, session-scoped drafts per conversation, and paginated message history. Presence and last-seen status are available with an account privacy toggle. One-to-one and group voice/video calls use browser WebRTC and require microphone/camera permission; group calls support up to eight participants.

## Supabase setup

1. Create a Supabase project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. In **SQL Editor**, run [`supabase/schema.sql`](./supabase/schema.sql) for a new project. For an existing ChitChat project, run these migrations in order:
   - [`supabase/migrations/20261129_friend_requests.sql`](./supabase/migrations/20261129_friend_requests.sql)
   - [`supabase/migrations/20261130_profile_appearance.sql`](./supabase/migrations/20261130_profile_appearance.sql)
   - [`supabase/migrations/20261130_usernames.sql`](./supabase/migrations/20261130_usernames.sql)
   - [`supabase/migrations/20261130_messenger_features.sql`](./supabase/migrations/20261130_messenger_features.sql)
   - [`supabase/migrations/20261130_chat_controls_and_history.sql`](./supabase/migrations/20261130_chat_controls_and_history.sql)
   - [`supabase/migrations/20261130_group_conversations.sql`](./supabase/migrations/20261130_group_conversations.sql)
   - [`supabase/migrations/20261201_group_moderation_and_privacy.sql`](./supabase/migrations/20261201_group_moderation_and_privacy.sql)
   - [`supabase/migrations/20261202_calls_search_and_moderation.sql`](./supabase/migrations/20261202_calls_search_and_moderation.sql)
   - [`supabase/migrations/20261203_message_pins_forwarding.sql`](./supabase/migrations/20261203_message_pins_forwarding.sql)
   - [`supabase/migrations/20261204_inbox_organization_filters.sql`](./supabase/migrations/20261204_inbox_organization_filters.sql)
3. In **Project Settings → API**, copy the Project URL and the publishable key (or legacy `anon` key). Never use or expose the `service_role` key in this frontend.
4. In **Authentication → URL Configuration**, set the local site URL to `http://127.0.0.1:5173` and add your deployed site origin plus `/**` to the redirect allow list so email confirmations and password resets return to the app.

## Run locally

```sh
npm install
Copy-Item .env.example .env.local
```

Set `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` in `.env.local`, then start the app:

```sh
npm run dev
```

Open the URL Vite prints. Supabase email confirmation may be enabled by default; confirm the signup email before logging in.

Voice/video calling uses secure, authenticated Supabase Realtime signaling. The included `ice-servers` Edge Function issues short-lived, per-user TURN credentials using a shared secret held only by Supabase. To enable reliable calls across restrictive NATs:

1. Deploy the function with the Supabase CLI: `supabase functions deploy ice-servers`.
2. Configure `TURN_URLS` (comma-separated `turn:`/`turns:` endpoints) and `TURN_SHARED_SECRET` (the coturn shared secret) as Supabase Edge Function secrets; optionally set `TURN_TTL_SECONDS` (60–600, default 300). The function verifies the caller's Supabase access token before issuing credentials.
3. Set `VITE_TURN_ENABLED=true` in local/Vercel app environment variables and rebuild/redeploy the frontend. The default `false` setting uses public STUN only and cannot guarantee calls on restrictive networks.

Calls require the app to be open in a browser tab; offline push delivery is not configured.

Browser message and incoming-call alerts require notification permission and can be enabled in Profile & settings. This preference is stored per account in the browser; muted conversations suppress message alerts.

Blocking a direct contact immediately hides the conversation for both participants and prevents further access to its messages. Reports are stored privately and can be triaged in the administrator dashboard.

The report-review dashboard is available only to accounts with the trusted Supabase Auth `app_metadata` value `{"role":"admin"}`. Assign that value through the Supabase Dashboard or a trusted server using the Auth Admin API; never expose a service-role key in the browser. Group calls are peer-to-peer mesh calls with an eight-participant limit. A TURN server is recommended for users behind restrictive NATs or corporate firewalls.

## Deploy to Vercel

Import the GitHub repository in Vercel. Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as Vercel environment variables for Production and Preview, then deploy. The `vercel.json` file configures the Vite build.

The publishable/anon key is intended for browser use; database access is restricted by the RLS policies in the SQL schema. Do not put a Supabase service-role key in the app or GitHub.
