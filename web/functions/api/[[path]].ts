// Cloudflare Pages Function: forwards /api/* to the Daloy API on Render so the browser stays on
// one origin and the session cookie is first-party.
interface Env {
  API_ORIGIN: string;
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  const incoming = new URL(request.url);
  const target = new URL(incoming.pathname + incoming.search, env.API_ORIGIN);
  const headers = new Headers(request.headers);
  headers.delete("host");
  headers.set("x-forwarded-host", incoming.host);
  headers.set("x-forwarded-proto", "https");
  const init: RequestInit = { method: request.method, headers, redirect: "manual" };
  if (request.method !== "GET" && request.method !== "HEAD") init.body = request.body;
  try {
    return await fetch(target.toString(), init);
  } catch {
    // Render is asleep or restarting: the dashboard shows its "waking up" screen on 503.
    return new Response(JSON.stringify({ error: "api_unreachable" }), { status: 503, headers: { "content-type": "application/json" } });
  }
};
