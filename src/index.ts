import { DosTerminalDO, type Env } from "./session-do.js";

export { DosTerminalDO };

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" }
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const match = url.pathname.match(/^\/api\/session\/([A-Za-z0-9_-]{1,64})\/(ws|input|reset|status)$/);

    if (match) {
      const [, sessionId, action] = match;
      const stub = env.DOS_TERMINAL.getByName(sessionId);

      if (action === "ws" && request.method === "GET") {
        return stub.fetch(request);
      }

      if (action === "input" && request.method === "POST") {
        let body: { data?: string; ascii?: number; scancode?: number } = {};
        try {
          body = (await request.json()) as { data?: string; ascii?: number; scancode?: number };
        } catch {
          return jsonResponse({ ok: false, error: "Invalid JSON body" }, 400);
        }
        const res = await stub.sendInput(body.data ?? "", body.ascii, body.scancode);
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "reset" && request.method === "POST") {
        const res = await stub.resetMachine();
        return jsonResponse({ ok: true, ...res });
      }

      if (action === "status" && request.method === "GET") {
        const status = await stub.getStatus();
        return jsonResponse({ ok: true, status });
      }

      return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    }

    return env.ASSETS.fetch(request);
  }
};
