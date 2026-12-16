/*
 * net.js — WebSocket link from this browser to its game room on Cloudflare.
 *
 * The room (a Durable Object) runs the game; this page only sends actions and
 * renders the state it receives. The socket URL is built from the page's own
 * host, so the site works unchanged on *.workers.dev or a custom domain.
 *
 * Mobile browsers often drop sockets silently (screen lock, network switch),
 * so we ping every few seconds and treat a silent link as dead.
 */
(function () {
  "use strict";

  var PING_MS = 4000;
  var SILENCE_MS = 15000; // no pong/data this long => link is dead
  var CONNECT_TIMEOUT_MS = 12000;

  function Net() {
    this.ws = null;
    this.handlers = {};
    this.hbTimer = null;
    this.closed = false; // destroyed on purpose
  }

  Net.prototype.on = function (event, cb) {
    this.handlers[event] = cb;
    return this;
  };

  Net.prototype._emit = function (event) {
    if (this.closed) return;
    var cb = this.handlers[event];
    if (cb) cb.apply(null, Array.prototype.slice.call(arguments, 1));
  };

  // Ask the server for a new room. Resolves { code, hostKey }.
  Net.createRoom = function () {
    return fetch("/api/rooms", { method: "POST", cache: "no-store" }).then(function (r) {
      if (!r.ok) throw { type: r.status === 429 ? "rate" : "server", status: r.status };
      return r.json();
    });
  };

  // Open the socket. Resolves once connected; rejects with { type, code }.
  // After that: 'message' (obj), 'kicked', 'lost' ({code}) events.
  Net.prototype.connect = function (code) {
    var self = this;
    return new Promise(function (resolve, reject) {
      var proto = location.protocol === "https:" ? "wss:" : "ws:";
      var ws;
      try {
        ws = new WebSocket(proto + "//" + location.host + "/ws/" + encodeURIComponent(code));
      } catch (e) {
        reject({ type: "network" });
        return;
      }
      self.ws = ws;
      var opened = false;
      var done = false;
      var lastHeard = Date.now();
      var timer = setTimeout(function () {
        if (!opened) finish({ type: "timeout" });
      }, CONNECT_TIMEOUT_MS);

      function finish(err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(self.hbTimer);
        try {
          ws.close();
        } catch (e) {}
        if (!opened) reject(err);
        else self._emit("lost", err);
      }

      ws.onopen = function () {
        opened = true;
        clearTimeout(timer);
        lastHeard = Date.now();
        var lastTick = Date.now();
        clearInterval(self.hbTimer);
        self.hbTimer = setInterval(function () {
          var now = Date.now();
          // Our own timers were paused (background tab): don't blame the link.
          if (now - lastTick > PING_MS * 2.5) lastHeard = now;
          lastTick = now;
          if (now - lastHeard > SILENCE_MS) {
            finish({ type: "silent" });
            return;
          }
          if (ws.readyState === 1) ws.send("ping");
        }, PING_MS);
        resolve();
      };

      ws.onmessage = function (e) {
        lastHeard = Date.now();
        if (e.data === "pong" || typeof e.data !== "string") return;
        var msg;
        try {
          msg = JSON.parse(e.data);
        } catch (err) {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "kicked") {
          done = true;
          clearInterval(self.hbTimer);
          self._emit("kicked", msg.reason === "host" ? "host" : "replaced");
          return;
        }
        self._emit("message", msg);
      };

      ws.onclose = function (e) {
        if (done) return;
        if (e.code === 4001 || e.code === 4003) {
          done = true;
          clearInterval(self.hbTimer);
          self._emit("kicked", e.code === 4003 ? "host" : "replaced");
          return;
        }
        var type =
          e.code === 4404
            ? "no-room"
            : e.code === 4429
            ? "full"
            : e.code === 4430
            ? "rate"
            : "closed";
        finish({ type: type, code: e.code });
      };
      ws.onerror = function () {
        // onclose follows with the details.
      };
    });
  };

  Net.prototype.connected = function () {
    return !!(this.ws && this.ws.readyState === 1);
  };

  Net.prototype.send = function (msg) {
    if (this.connected()) {
      try {
        this.ws.send(JSON.stringify(msg));
        return true;
      } catch (e) {}
    }
    return false;
  };

  Net.prototype.destroy = function () {
    this.closed = true;
    clearInterval(this.hbTimer);
    try {
      if (this.ws) this.ws.close(1000);
    } catch (e) {}
  };

  window.Net = Net;
})();
