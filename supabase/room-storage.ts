const expectedHash = Deno.env.get("ROOM_STORAGE_TOKEN_HASH") ?? "__TOKEN_HASH__";
const api = new URL("/rest/v1/game_documents", Deno.env.get("SUPABASE_URL")!);
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const headers = { apikey: serviceKey, authorization: `Bearer ${serviceKey}` };
const validPath = (path: unknown): path is string =>
  typeof path === "string" && /^social-book-hunt\/\d{6}\/(room|questions)\.json$/.test(path);

async function authorized(request: Request) {
  const match = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9+/=]{44})$/);
  if (!match) return false;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1])));
  let difference = 0;
  for (let i = 0; i < bytes.length; i++) {
    difference |= bytes[i] ^ Number.parseInt(expectedHash.slice(i * 2, i * 2 + 2), 16);
  }
  return /^[a-f0-9]{64}$/.test(expectedHash) && difference === 0;
}

Deno.serve(async request => {
  if (request.method !== "POST" || !await authorized(request)) return new Response(null, { status: 401 });
  const body = await request.json();
  const url = new URL(api);
  if (body.action === "create" && validPath(body.roomPath) && validPath(body.questionsPath)) {
    const response = await fetch(url, {
      method: "POST", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify([{ path: body.roomPath, value: body.room }, { path: body.questionsPath, value: body.questions }]),
    });
    if (response.status === 409) return Response.json({ saved: false });
    if (response.ok) return Response.json({ saved: true });
  } else if (validPath(body.path)) {
    url.searchParams.set("path", `eq.${body.path}`);
    url.searchParams.set("expires_at", `gt.${new Date().toISOString()}`);
    if (body.action === "read") {
      url.searchParams.set("select", "value,revision");
      const response = await fetch(url, { headers });
      if (response.ok) {
        const [row] = await response.json();
        return Response.json(row ?? null);
      }
    } else if (body.action === "update" && typeof body.revision === "string" && /^[a-f0-9-]{36}$/i.test(body.revision)) {
      url.searchParams.set("revision", `eq.${body.revision}`);
      url.searchParams.set("select", "revision");
      const response = await fetch(url, {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json", prefer: "return=representation" },
        body: JSON.stringify({ value: body.value, revision: crypto.randomUUID() }),
      });
      if (response.ok) return Response.json({ saved: (await response.json()).length === 1 });
    }
  }
  return Response.json({ error: "Storage operation failed" }, { status: 502 });
});
