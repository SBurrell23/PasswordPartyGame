/*
 * net.js — thin PeerJS wrapper for host-authoritative P2P.
 *
 * Host: creates a Peer whose id is ROOM_PREFIX + room code; accepts
 *       connections from clients and keeps them in `conns`.
 * Client: creates a Peer with a random id and connects to the host.
 *
 * Message shapes on the wire:
 *   client -> host : { type:'hello', name, token }   (sent right after connect)
 *                    { type:'action', action:{...} }
 *   host   -> client: { type:'state', state:{...} }
 *   both directions: { type:'ping' }                 (heartbeat, swallowed here)
 *
 * Mobile browsers routinely drop WebRTC links (screen lock, app switch, network
 * hand-off) without ever firing a `close` event, so both sides run a heartbeat
 * and treat a silent link as dead.
 */
(function () {
  "use strict";

  // Namespaces our peer ids on the shared PeerJS cloud server so a room code
  // can never collide with (or connect to) some other app's peer.
  var ROOM_PREFIX = "pwparty-v1-";

  // Default PeerJS cloud signalling server (includes STUN + TURN relays).
  var PEER_OPTS = { debug: 1 };

  var PING_MS = 3000; // heartbeat interval
  var HOST_SILENCE_MS = 12000; // host drops a client silent this long
  var CLIENT_SILENCE_MS = 10000; // client gives up on a host silent this long
  var JOIN_TIMEOUT_MS = 15000; // max wait for a join to complete
  var MAX_CONNS = 12; // 4 players + spectators/reconnect overlap
  var RATE_WINDOW_MS = 1000;
  var RATE_MAX = 30; // messages per peer per window (pings included)

  function Net() {
    this.peer = null;
    this.isHost = false;
    this.myId = null;
    this.hostConn = null; // client only
    this.conns = {}; // host only: peerId -> DataConnection
    this.meta = {}; // host only: peerId -> { lastSeen, winStart, winCount }
    this.handlers = {};
    this.hbTimer = null;
    this.destroyed = false;
  }

  Net.ROOM_PREFIX = ROOM_PREFIX;

  Net.prototype.on = function (event, cb) {
    this.handlers[event] = cb;
    return this;
  };

  Net.prototype._emit = function (event) {
    if (this.destroyed) return;
    var cb = this.handlers[event];
    if (cb) cb.apply(null, Array.prototype.slice.call(arguments, 1));
  };

  function safeSend(conn, msg) {
    try {
      if (conn && conn.open) conn.send(msg);
    } catch (e) {}
  }

  /* ---------------------------- host ---------------------------- */

  Net.prototype.host = function (roomCode) {
    var self = this;
    this.isHost = true;
    return new Promise(function (resolve, reject) {
      self.peer = new Peer(ROOM_PREFIX + roomCode, PEER_OPTS);
      self.peer.on("open", function (id) {
        self.myId = id;
        self._startHostHeartbeat();
        resolve(id);
      });
      self.peer.on("error", function (err) {
        if (self.myId) self._emit("error", err);
        else reject(err);
      });
      self.peer.on("connection", function (conn) {
        self._onHostConn(conn);
      });
      self.peer.on("disconnected", function () {
        // Keep the signalling link alive so players can (re)join.
        self.ensureSignalling();
      });
    });
  };

  // Re-open the signalling websocket if it dropped (e.g. phone was asleep).
  Net.prototype.ensureSignalling = function () {
    var self = this;
    if (this.destroyed || !this.peer || this.peer.destroyed) return;
    if (!this.peer.disconnected) return;
    try {
      this.peer.reconnect();
    } catch (e) {
      setTimeout(function () {
        self.ensureSignalling();
      }, 3000);
    }
  };

  Net.prototype._openConnCount = function () {
    var n = 0;
    for (var id in this.conns) n++;
    return n;
  };

  Net.prototype._onHostConn = function (conn) {
    var self = this;
    conn.on("open", function () {
      if (self._openConnCount() >= MAX_CONNS) {
        try {
          conn.close();
        } catch (e) {}
        return;
      }
      var old = self.conns[conn.peer];
      if (old && old !== conn) {
        try {
          old.close();
        } catch (e) {}
      }
      self.conns[conn.peer] = conn;
      self.meta[conn.peer] = {
        lastSeen: Date.now(),
        winStart: Date.now(),
        winCount: 0,
      };
      self._emit("peeropen", conn.peer);
    });
    conn.on("data", function (data) {
      if (self.conns[conn.peer] !== conn) return; // stale/rejected link
      var m = self.meta[conn.peer];
      var now = Date.now();
      if (m) {
        m.lastSeen = now;
        if (now - m.winStart > RATE_WINDOW_MS) {
          m.winStart = now;
          m.winCount = 0;
        }
        if (++m.winCount > RATE_MAX) return; // flood: drop
      }
      if (!data || typeof data !== "object" || data.type === "ping") return;
      self._emit("data", conn.peer, data);
    });
    var closed = false;
    function onClose() {
      if (closed) return;
      closed = true;
      if (self.conns[conn.peer] === conn) {
        delete self.conns[conn.peer];
        delete self.meta[conn.peer];
        self._emit("peerclose", conn.peer);
      }
    }
    conn.on("close", onClose);
    conn.on("error", onClose);
  };

  Net.prototype._startHostHeartbeat = function () {
    var self = this;
    clearInterval(this.hbTimer);
    this.hbTimer = setInterval(function () {
      var now = Date.now();
      for (var id in self.conns) {
        var c = self.conns[id];
        var m = self.meta[id];
        if (m && now - m.lastSeen > HOST_SILENCE_MS) {
          self.closePeer(id);
          continue;
        }
        safeSend(c, { type: "ping" });
      }
    }, PING_MS);
  };

  // Host: drop a client's link (and report it as closed).
  Net.prototype.closePeer = function (peerId) {
    var c = this.conns[peerId];
    if (!c) return;
    delete this.conns[peerId];
    delete this.meta[peerId];
    try {
      c.close();
    } catch (e) {}
    this._emit("peerclose", peerId);
  };

  /* --------------------------- client --------------------------- */

  Net.prototype.join = function (roomCode) {
    var self = this;
    this.isHost = false;
    return new Promise(function (resolve, reject) {
      var settled = false;
      var lastHeard = Date.now();
      function fail(err) {
        if (settled) return;
        settled = true;
        clearTimeout(joinTimer);
        reject(err);
      }
      var joinTimer = setTimeout(function () {
        fail({ type: "timeout" });
      }, JOIN_TIMEOUT_MS);

      self.peer = new Peer(PEER_OPTS);
      self.peer.on("open", function (id) {
        if (settled) return;
        self.myId = id;
        var conn = self.peer.connect(ROOM_PREFIX + roomCode, { reliable: true });
        self.hostConn = conn;
        conn.on("open", function () {
          if (settled) return;
          settled = true;
          clearTimeout(joinTimer);
          lastHeard = Date.now();
          clearInterval(self.hbTimer);
          self.hbTimer = setInterval(function () {
            if (Date.now() - lastHeard > CLIENT_SILENCE_MS) {
              lostHost();
              return;
            }
            safeSend(conn, { type: "ping" });
          }, PING_MS);
          resolve(id);
        });
        conn.on("data", function (data) {
          lastHeard = Date.now();
          if (!data || typeof data !== "object" || data.type === "ping") return;
          self._emit("data", roomCode, data);
        });
        var lost = false;
        function lostHost() {
          if (lost) return;
          lost = true;
          clearInterval(self.hbTimer);
          if (!settled) {
            fail({ type: "peer-unavailable" });
            return;
          }
          self._emit("hostclose");
        }
        conn.on("close", lostHost);
        conn.on("error", function (err) {
          if (!settled) fail(err);
          else lostHost();
        });
      });
      self.peer.on("error", function (err) {
        if (!settled) fail(err);
        else self._emit("error", err);
      });
    });
  };

  Net.prototype.hostConnected = function () {
    return !!(this.hostConn && this.hostConn.open);
  };

  /* --------------------------- sending -------------------------- */

  Net.prototype.sendToHost = function (msg) {
    safeSend(this.hostConn, msg);
  };

  Net.prototype.sendTo = function (peerId, msg) {
    safeSend(this.conns[peerId], msg);
  };

  Net.prototype.destroy = function () {
    this.destroyed = true;
    clearInterval(this.hbTimer);
    try {
      if (this.peer) this.peer.destroy();
    } catch (e) {}
  };

  window.Net = Net;
})();
