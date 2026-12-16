/*
 * worker.js — Cloudflare Worker entry point.
 *
 *   POST /api/rooms      -> create a room, returns { code, hostKey }
 *   GET  /ws/<CODE>      -> WebSocket into that room's Durable Object
 *   everything else      -> static site from /public (Workers Static Assets)
 *
 * Abuse limits (per IP, see wrangler.jsonc): lobby creation, connections, and
 * — strictest — connections to room codes that don't exist, which is what a
 * bot guessing codes mostly produces.
 *
 * Nothing here knows the site's domain: the page connects back to whatever
 * host served it, so moving from *.workers.dev to a custom domain is only a
 * wrangler.jsonc change.
 */
import { Room } from "./room.js";

export { Room };

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LEN = 4;

function genCode() {
  const a = new Uint8Array(CODE_LEN);
  crypto.getRandomValues(a);
  let s = "";
  for (const b of a) s += CODE_CHARS[b % CODE_CHARS.length];
  return s;
}

function roomStub(env, code) {
  return env.ROOMS.get(env.ROOMS.idFromName(code));
}

// Browsers always send Origin on WebSocket/fetch POSTs; refuse other sites.
function sameOrigin(request, url) {
  const origin = request.headers.get("Origin");
  if (!origin) return true; // non-browser clients
  try {
    return new URL(origin).host === url.host;
  } catch (e) {
    return false;
  }
}

function clientIp(request) {
  return request.headers.get("CF-Connecting-IP") || "unknown";
}

// Returns true if allowed. Fails open if the limiter is unavailable, so a
// Cloudflare hiccup can't lock everyone out of the game.
async function allow(limiter, key) {
  if (!limiter) return true;
  try {
    const { success } = await limiter.limit({ key });
    return success;
  } catch (e) {
    return true;
  }
}

// Refuse a WebSocket with a close code the page understands (a plain HTTP
// error would look like a network failure to the browser).
function refuseSocket(code, reason) {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/rooms") {
      if (request.method !== "POST") return json({ error: "method" }, 405);
      if (!sameOrigin(request, url)) return json({ error: "origin" }, 403);
      if (!(await allow(env.CREATE_LIMIT, clientIp(request)))) {
        return json({ error: "rate" }, 429);
      }
      // Retry on the (rare) collision with a room that's still in use.
      for (let i = 0; i < 8; i++) {
        const code = genCode();
        const res = await roomStub(env, code).fetch("https://room/init", {
          method: "POST",
          body: JSON.stringify({ code }),
        });
        if (res.status === 200) return json(await res.json());
      }
      return json({ error: "busy" }, 503);
    }

    const m = url.pathname.match(/^\/ws\/([A-Z0-9]{4,8})$/);
    if (m) {
      if (request.headers.get("Upgrade") !== "websocket")
        return new Response("Expected WebSocket", { status: 426 });
      if (!sameOrigin(request, url)) return new Response("Forbidden", { status: 403 });
      const ip = clientIp(request);
      if (!(await allow(env.CONNECT_LIMIT, ip))) return refuseSocket(4430, "Too many attempts");
      const stub = roomStub(env, m[1]);
      if (!(await stub.exists())) {
        // A wrong code. Only these count toward the strict guessing limit.
        if (!(await allow(env.MISS_LIMIT, ip))) return refuseSocket(4430, "Too many attempts");
        return refuseSocket(4404, "No such room");
      }
      return stub.fetch(request);
    }

    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/ws/")) {
      return json({ error: "not found" }, 404);
    }
    return env.ASSETS.fetch(request);
  },
};
