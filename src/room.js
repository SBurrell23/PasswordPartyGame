/*
 * room.js — one Durable Object per game room.
 *
 * Every phone holds one WebSocket to its room. The room runs the GameEngine,
 * saves it to Durable Object storage after every change, and sends each player
 * their own filtered view (guessers never receive the live word).
 *
 * Uses the WebSocket Hibernation API, so the object can be evicted from memory
 * without dropping sockets; on wake-up the constructor reloads from storage.
 * Heartbeat pings are answered here (not via setWebSocketAutoResponse, which
 * kept the sweep alarm from firing) so we know when each phone last spoke.
 *
 * Wire protocol (JSON text frames, plus the literal strings "ping"/"pong"):
 *   client -> room : { type:'hello', token, name, hostKey? }
 *                    { type:'action', action:{...} }
 *                    { type:'leave' }
 *   room -> client : { type:'state', state:{...} }
 *                    { type:'kicked' }   (same player connected elsewhere)
 * Close codes: 4404 no such room, 4429 room full, 4001 replaced, 4000 timeout.
 */
import { DurableObject } from "cloudflare:workers";
import { GameEngine } from "./game.js";

const MAX_SOCKETS = 16; // 4 players + spectators + reconnect overlap
const MAX_MSG_BYTES = 4096;
const RATE_WINDOW_MS = 1000;
const RATE_MAX = 20; // messages per socket per second (pings don't count)
const SWEEP_MS = 15000; // how often to look for dead sockets while occupied
const SOCKET_SILENCE_MS = 40000; // no ping for this long => socket is dead
const HELLO_TIMEOUT_MS = 15000; // sockets must identify themselves quickly
const EMPTY_ROOM_TTL_MS = 6 * 60 * 60 * 1000; // delete a room idle this long
const UNUSED_ROOM_TTL_MS = 30 * 60 * 1000; // created but nobody ever joined
const MAX_BANNED = 200; // kicked tokens remembered per room

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.meta = null; // { code, hostKey, tokens: {token: playerId}, created, lastActive }
    this.engine = null;
    this.dirty = false;
    this.rates = new WeakMap(); // ws -> { start, count } (in-memory only)
    this.seen = new WeakMap(); // ws -> last time we heard anything (in-memory)
    ctx.blockConcurrencyWhile(() => this.load());
  }

  /* ----------------------------- storage ----------------------------- */

  async load() {
    const [meta, saved] = await Promise.all([
      this.ctx.storage.get("meta"),
      this.ctx.storage.get("engine"),
    ]);
    this.meta = meta || null;
    if (!this.meta || !saved) return;
    this.engine = GameEngine.restore(saved, () => this.onChange());
    // Reconcile "online" flags with the sockets that survived hibernation.
    const live = new Set(this.sockets().map((ws) => this.att(ws).pid).filter(Boolean));
    for (const id in this.engine.state.players) {
      const p = this.engine.state.players[id];
      if (p.connected && !live.has(id)) this.engine.removePlayer(id);
      else if (!p.connected && live.has(id)) this.engine.addPlayer(id, p.name);
    }
    await this.flush();
  }

  // Persist (if anything changed) and point the alarm at the next deadline.
  async flush() {
    if (!this.meta) return;
    if (this.dirty && this.engine) {
      this.dirty = false;
      await this.ctx.storage.put({ meta: this.meta, engine: this.engine.serialize() });
    }
    const now = Date.now();
    const times = [];
    const t = this.engine && this.engine.nextTimerAt();
    if (t) times.push(t);
    if (this.sockets().length) times.push(now + SWEEP_MS);
    else {
      const ttl = this.engine && this.engine.state.order.length ? EMPTY_ROOM_TTL_MS : UNUSED_ROOM_TTL_MS;
      times.push((this.meta.lastActive || this.meta.created) + ttl);
    }
    await this.ctx.storage.setAlarm(Math.max(now + 50, Math.min(...times)));
  }

  /* ----------------------------- helpers ----------------------------- */

  sockets() {
    return this.ctx.getWebSockets();
  }

  att(ws) {
    try {
      return ws.deserializeAttachment() || {};
    } catch (e) {
      return {};
    }
  }

  send(ws, msg) {
    try {
      ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
    } catch (e) {}
  }

  // Engine changed: mark for saving and send every player their own view.
  onChange() {
    this.dirty = true;
    const state = this.engine.state;
    for (const ws of this.sockets()) {
      const pid = this.att(ws).pid;
      if (pid) this.send(ws, { type: "state", state: GameEngine.viewFor(state, pid) });
    }
  }

  touch() {
    if (this.meta) this.meta.lastActive = Date.now();
    this.dirty = true;
  }

  /* --------------------------- HTTP / upgrade ------------------------- */

  // RPC from the Worker: does this room exist? (Lets the Worker rate-limit
  // connections to made-up codes before any socket is opened.)
  async exists() {
    return !!(this.meta && this.engine);
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Internal: called by the Worker when a lobby is created.
    if (url.pathname === "/init" && request.method === "POST") {
      if (this.meta) return new Response("taken", { status: 409 });
      const { code } = await request.json();
      const now = Date.now();
      this.meta = { code, hostKey: randomHex(16), tokens: {}, created: now, lastActive: now };
      this.engine = new GameEngine(() => this.onChange());
      this.engine.state.roomCode = code;
      this.dirty = true;
      await this.flush();
      return Response.json({ code, hostKey: this.meta.hostKey });
    }

    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    if (!this.meta || !this.engine) {
      server.close(4404, "No such room");
    } else if (this.sockets().length > MAX_SOCKETS) {
      server.close(4429, "Room is full");
    } else {
      server.serializeAttachment({ pid: null, joined: Date.now() });
      await this.flush(); // make sure the sweep alarm is armed
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /* ------------------------- WebSocket events ------------------------- */

  async webSocketMessage(ws, raw) {
    if (!this.engine) return;
    if (typeof raw !== "string" || raw.length > MAX_MSG_BYTES) return;
    const now = Date.now();
    this.seen.set(ws, now);
    if (raw === "ping") return this.send(ws, "pong");
    let r = this.rates.get(ws);
    if (!r || now - r.start > RATE_WINDOW_MS) this.rates.set(ws, (r = { start: now, count: 0 }));
    if (++r.count > RATE_MAX) return;

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const att = this.att(ws);

    if (msg.type === "hello") this.onHello(ws, att, msg);
    else if (msg.type === "action" && att.pid && msg.action && msg.action.type === "kick")
      this.kick(att.pid, msg.action.id);
    else if (msg.type === "action" && att.pid) this.engine.dispatch(att.pid, msg.action);
    else if (msg.type === "leave" && att.pid) {
      ws.serializeAttachment({ ...att, pid: null, left: true });
      this.engine.leave(att.pid);
      try {
        ws.close(1000, "Left");
      } catch (e) {}
    }
    this.touch();
    await this.flush();
  }

  // Host removes a player: drop them from the game, close their sockets, and
  // refuse their token from now on so their page can't just rejoin.
  kick(byPid, targetPid) {
    if (typeof targetPid !== "string") return;
    if (!this.engine.kick(byPid, targetPid)) return;
    const banned = this.meta.banned || (this.meta.banned = []);
    for (const [token, pid] of Object.entries(this.meta.tokens)) {
      if (pid === targetPid) {
        delete this.meta.tokens[token];
        banned.push(token);
      }
    }
    if (banned.length > MAX_BANNED) banned.splice(0, banned.length - MAX_BANNED);
    this.dirty = true; // meta is saved together with the engine
    for (const ws of this.sockets()) {
      if (this.att(ws).pid !== targetPid) continue;
      ws.serializeAttachment({ ...this.att(ws), pid: null });
      this.send(ws, { type: "kicked", reason: "host" });
      try {
        ws.close(4003, "Removed by host");
      } catch (e) {}
    }
  }

  onHello(ws, att, msg) {
    if (att.pid) {
      // Already seated: a repeat hello is just a rename.
      this.engine.rename(att.pid, msg.name);
      return;
    }
    const token = typeof msg.token === "string" ? msg.token : "";
    if (!/^[0-9a-f]{32}$/.test(token)) {
      ws.close(4400, "Bad hello");
      return;
    }
    if (this.meta.banned && this.meta.banned.includes(token)) {
      this.send(ws, { type: "kicked", reason: "host" });
      ws.close(4003, "Removed by host");
      return;
    }
    const st = this.engine.state;
    let pid = this.meta.tokens[token];
    if (!pid || !st.players[pid]) {
      pid = pid || "p" + randomHex(4);
      this.meta.tokens[token] = pid;
    }
    // The same player connected from somewhere else: that older socket is
    // told it was replaced (so it stops reconnecting) and closed.
    for (const other of this.sockets()) {
      if (other !== ws && this.att(other).pid === pid) {
        other.serializeAttachment({ ...this.att(other), pid: null });
        this.send(other, { type: "kicked" });
        try {
          other.close(4001, "Replaced");
        } catch (e) {}
      }
    }
    ws.serializeAttachment({ ...att, pid });
    const isCreator = typeof msg.hostKey === "string" && msg.hostKey === this.meta.hostKey;
    if (isCreator && !st.hostId) this.engine.setHost(pid, msg.name);
    else this.engine.addPlayer(pid, msg.name); // broadcasts, including to ws
    if (!st.hostId) this.engine.handOffHost();
  }

  async webSocketClose(ws, code, reason) {
    this.dropSocket(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch (e) {}
    await this.flush();
  }

  async webSocketError(ws) {
    this.dropSocket(ws);
    await this.flush();
  }

  // A socket went away: its player is offline unless another socket has them.
  dropSocket(ws) {
    const pid = this.att(ws).pid;
    try {
      ws.serializeAttachment({ ...this.att(ws), pid: null });
    } catch (e) {}
    if (!pid || !this.engine) return;
    const stillHere = this.sockets().some((o) => o !== ws && this.att(o).pid === pid);
    if (!stillHere) this.engine.removePlayer(pid);
    this.touch();
  }

  /* ------------------------------ alarm ------------------------------ */

  async alarm() {
    if (!this.meta) return;
    const now = Date.now();

    // Close sockets that stopped pinging (phone died / network vanished).
    for (const ws of this.sockets()) {
      const att = this.att(ws);
      // After a wake-up the in-memory map is empty: start the clock fresh.
      if (!this.seen.has(ws)) this.seen.set(ws, Math.max(now - SWEEP_MS, att.joined || 0));
      const silent = now - this.seen.get(ws) > SOCKET_SILENCE_MS;
      const neverHello = !att.pid && !att.left && now - (att.joined || 0) > HELLO_TIMEOUT_MS;
      if (silent || neverHello) {
        this.dropSocket(ws);
        try {
          ws.close(4000, "Timed out");
        } catch (e) {}
      }
    }

    if (this.engine) this.engine.runDue(now);

    // Empty for too long: wipe the room so its code can be reused.
    if (!this.sockets().length) {
      const ttl = this.engine && this.engine.state.order.length ? EMPTY_ROOM_TTL_MS : UNUSED_ROOM_TTL_MS;
      if (now >= (this.meta.lastActive || this.meta.created) + ttl) {
        this.meta = null;
        this.engine = null;
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        return;
      }
    }
    await this.flush();
  }
}
