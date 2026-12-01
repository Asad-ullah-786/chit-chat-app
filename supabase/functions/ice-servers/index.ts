const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return respond({ error: "Method not allowed" }, 405);

  const authorization = request.headers.get("Authorization");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const sharedSecret = Deno.env.get("TURN_SHARED_SECRET");
  const turnUrls = (Deno.env.get("TURN_URLS") || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);

  if (!authorization?.startsWith("Bearer ") || !supabaseUrl || !anonKey) {
    return respond({ error: "Authentication is required" }, 401);
  }
  if (!sharedSecret || !turnUrls.length || turnUrls.some((url) => !/^turns?:/i.test(url))) {
    return respond({ error: "TURN service configuration is incomplete" }, 503);
  }

  const userResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { Authorization: authorization, apikey: anonKey },
  });
  if (!userResponse.ok) return respond({ error: "The session is invalid or expired" }, 401);
  const user = await userResponse.json();
  if (typeof user.id !== "string") return respond({ error: "The session has no authenticated user" }, 401);

  const configuredTtl = Number(Deno.env.get("TURN_TTL_SECONDS") || 300);
  const ttlSeconds = Number.isFinite(configuredTtl)
    ? Math.max(60, Math.min(Math.floor(configuredTtl), 600))
    : 300;
  const username = `${Math.floor(Date.now() / 1000) + ttlSeconds}:${user.id}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(sharedSecret),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(username));
  const credential = btoa(String.fromCharCode(...new Uint8Array(signature)));

  return respond({
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: turnUrls, username, credential },
    ],
    expiresIn: ttlSeconds,
  });
});
