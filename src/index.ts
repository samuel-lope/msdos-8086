import { DosTerminalDO, type Env } from "./session-do.js";

export { DosTerminalDO };

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

const SESSION_ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

function generateSessionId(length = 16): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let id = "";
  for (let i = 0; i < length; i++) {
    id += SESSION_ID_ALPHABET[bytes[i]! % SESSION_ID_ALPHABET.length];
  }
  return id;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (
      url.pathname === "/" ||
      url.pathname === "/index.html" ||
      url.pathname === "/swagger" ||
      url.pathname === "/api/docs"
    ) {
      return Response.redirect(new URL("/docs/", url.origin).toString(), 302);
    }

    if (url.pathname === "/api/session" && request.method === "OPTIONS") {
      // Preflight do fetch cross-origin do uniterm (a cunhagem é o único
      // endpoint da API chamado de outra origem).
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "POST, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400"
        }
      });
    }

    if (url.pathname === "/api/session" && request.method === "POST") {
      // Cunha o id de uma sessão nova (o msdos-8086 não tinha geração no
      // servidor; o basic-m6502 tinha e ganhou o endpoint equivalente,
      // POST /session). A sessão nasce no primeiro uso (ws/input/reset/
      // status); aqui só se gera o id, único e imprevisível, para o
      // terminal no uniterm ter certeza de que a sessão é do usuário.
      // CORS aberto: quem chama é a página do uniterm, de outra origem.
      const res = jsonResponse({ ok: true, sessionId: generateSessionId() }, 201);
      res.headers.set("access-control-allow-origin", "*");
      return res;
    }

    const match = url.pathname.match(
      /^\/api\/session\/([A-Za-z0-9_-]{1,64})\/(ws|input|reset|flush|reset-drive|status)$/
    );

    if (match) {
      const [, sessionId, action] = match;
      const stub = env.DOS_TERMINAL.getByName(sessionId);

      if (action === "ws" && request.method === "GET") {
        const headers = new Headers(request.headers);
        headers.set("X-Session-Id", sessionId);
        return stub.fetch(new Request(request, { headers }));
      }

      if (action === "input" && request.method === "POST") {
        let body: { data?: string; ascii?: number; scancode?: number } = {};
        try {
          body = (await request.json()) as { data?: string; ascii?: number; scancode?: number };
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const res = await stub.sendInput(sessionId, body.data ?? "", body.ascii, body.scancode);
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "reset" && request.method === "POST") {
        const res = await stub.resetMachine(sessionId);
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "flush" && request.method === "POST") {
        const res = await stub.flushDrive(sessionId);
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "reset-drive" && request.method === "POST") {
        const res = await stub.resetDrive(sessionId);
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "status" && request.method === "GET") {
        const status = await stub.getStatus(sessionId);
        return jsonResponse({ ok: true, status });
      }

      return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    }

    return env.ASSETS.fetch(request);
  }
};
