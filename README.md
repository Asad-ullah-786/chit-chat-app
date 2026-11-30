# ChitChat

ChitChat is a responsive social messenger with Supabase Auth, a Postgres database, row-level security, and Realtime friend requests, messages, and typing updates. Every member has a unique username; search by `@username` or display name, send a friend request, and start a direct conversation after it is accepted. Profiles include a shareable username, short bio, and avatar. Users can also recover/change passwords, edit their profile, and choose a saved light/dark theme.

## Supabase setup

1. Create a Supabase project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. In **SQL Editor**, run [`supabase/schema.sql`](./supabase/schema.sql) for a new project. For an existing ChitChat project, run these migrations in order:
   - [`supabase/migrations/20261129_friend_requests.sql`](./supabase/migrations/20261129_friend_requests.sql)
   - [`supabase/migrations/20261130_profile_appearance.sql`](./supabase/migrations/20261130_profile_appearance.sql)
   - [`supabase/migrations/20261130_usernames.sql`](./supabase/migrations/20261130_usernames.sql)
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

## Deploy to Vercel

Import the GitHub repository in Vercel. Add `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as Vercel environment variables for Production and Preview, then deploy. The `vercel.json` file configures the Vite build.

The publishable/anon key is intended for browser use; database access is restricted by the RLS policies in the SQL schema. Do not put a Supabase service-role key in the app or GitHub.
