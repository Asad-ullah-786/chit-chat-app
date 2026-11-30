# ChitChat

ChitChat is a responsive social messenger with Supabase Auth, a Postgres database, row-level security, and Realtime friend requests, messages, presence, and typing updates. Members can find each other by username, send friend requests, create and administer groups, block or report direct contacts, and search loaded chat history. Chats support replies, message editing/deletion, emoji reactions, private photo/video/audio/document attachments up to 25 MB, per-chat pin/archive/mute controls, direct-chat read receipts, browser notifications for messages and incoming calls on the open conversation, optional message sounds, and paginated message history. One-to-one voice and video calls use browser WebRTC and require microphone/camera permission; group calls are not implemented.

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

Voice/video calling uses a public STUN server for peer discovery. Networks that require TURN relaying may need a separately configured TURN service for reliable calls.

Browser message alerts require notification permission and can be enabled in Profile & settings. This preference is stored per account in the browser; muted conversations suppress those alerts.

Blocking a direct contact immediately hides the conversation for both participants and prevents further access to its messages. Reports are stored privately for administrator review; no admin review dashboard is included.

## Deploy to Vercel

Import the GitHub repository in Vercel. Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as Vercel environment variables for Production and Preview, then deploy. The `vercel.json` file configures the Vite build.

The publishable/anon key is intended for browser use; database access is restricted by the RLS policies in the SQL schema. Do not put a Supabase service-role key in the app or GitHub.
