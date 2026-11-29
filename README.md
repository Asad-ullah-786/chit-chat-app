# ChitChat

ChitChat is a responsive direct-messaging app with Supabase Auth, a Postgres database, row-level security, and Realtime message/typing updates.

## Supabase setup

1. Create a Supabase project at [supabase.com/dashboard](https://supabase.com/dashboard).
2. In **SQL Editor**, run [`supabase/schema.sql`](./supabase/schema.sql).
3. In **Project Settings → API**, copy the Project URL and the publishable key (or legacy `anon` key). Never use or expose the `service_role` key in this frontend.
4. In **Authentication → URL Configuration**, set the local site URL to `http://127.0.0.1:5173` and add your Vercel production URL to the redirect allow list.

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
