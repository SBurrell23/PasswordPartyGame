// Engine logic tests with a fake clock.  Run: npm test
import assert from "node:assert";
import { GameEngine as GE } from "../src/game.js";
import { WORD_LIST } from "../src/words.js";

// ---- fake clock: engine timers are data, so "advancing time" just runs them ----
let now = 1e12;
Date.now = () => now;
const engines = new Set();
function advance(ms) {
  const end = now + ms;
  for (let guard = 0; guard < 10000; guard++) {
    let next = null;
    for (const e of engines) {
      const t = e.nextTimerAt();
      if (t !== null && t <= end && (next === null || t < next)) next = t;
    }
    if (next === null) break;
    now = Math.max(now, next);
    for (const e of engines) e.runDue(now);
  }
  now = end;
}
function track(e) { engines.add(e); return e; }

let changes = 0;
function setup() {
  const e = track(new GE(() => changes++));
  e.state.roomCode = "TEST";
  e.setHost("host", "Hosty");
  for (const p of ["a", "b", "c"]) e.addPlayer(p, p.toUpperCase());
  e.dispatch("host", { type: "pickTeam", team: "red", role: "giver" });
  e.dispatch("a", { type: "pickTeam", team: "red", role: "guesser" });
  e.dispatch("b", { type: "pickTeam", team: "blue", role: "giver" });
  e.dispatch("c", { type: "pickTeam", team: "blue", role: "guesser" });
  return e;
}
const giverOf = (e, t) => e.giverOf(t).id;
let passed = 0;
function test(name, fn) { engines.clear(); fn(); passed++; console.log("ok -", name); }

test("names are sanitized", () => {
  const e = track(new GE(() => {}));
  e.setHost("host", "H");
  e.addPlayer("x", "a".repeat(500) + "\n<b>");
  assert.strictEqual(e.state.players.x.name.length, 20);
  e.addPlayer("y", { evil: 1 });
  assert.strictEqual(e.state.players.y.name, "Player");
  e.dispatch("y", { type: "rename", name: "   " });
  assert.strictEqual(e.state.players.y.name, "Player");
});

test("unknown senders and junk actions are ignored", () => {
  const e = setup();
  e.dispatch("nobody", { type: "pickTeam", team: "red", role: "giver" });
  e.dispatch("a", null); e.dispatch("a", "str"); e.dispatch("a", { type: 5 });
  e.dispatch("a", { type: "start" }); // not host
  assert.strictEqual(e.state.phase, "lobby");
  e.dispatch("host", { type: "setConfig", config: "junk" });
  e.dispatch("host", { type: "setConfig", config: { turnSeconds: 9999, totalRounds: 7 } });
  assert.strictEqual(e.state.config.turnSeconds, 30);
  assert.strictEqual(e.state.config.totalRounds, 6);
});

test("cannot start with an offline seated player", () => {
  const e = setup();
  e.removePlayer("c");
  e.dispatch("host", { type: "start" });
  assert.strictEqual(e.state.phase, "lobby");
  e.addPlayer("c", "C"); // reconnects within grace
  e.dispatch("host", { type: "start" });
  assert.strictEqual(e.state.phase, "decision");
});

test("offline lobby player is pruned after grace, reconnect cancels", () => {
  const e = setup();
  e.removePlayer("c");
  advance(10000); e.addPlayer("c", "C"); advance(40000);
  assert.ok(e.state.players.c && e.state.players.c.team === "blue");
  e.removePlayer("c"); advance(31000);
  assert.ok(!e.state.players.c);
});

test("guessers never get the word", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const s = e.state;
  assert.strictEqual(GE.viewFor(s, "a").word, null);
  assert.strictEqual(GE.viewFor(s, "c").word, null);
  assert.strictEqual(GE.viewFor(s, "spectator").word, null);
  assert.ok(GE.viewFor(s, "host").word);
  assert.ok(!("decisions" in GE.viewFor(s, "a")));
  assert.ok(!JSON.stringify(GE.viewFor(s, "a")).includes('"' + s.word + '"'));
});

test("stale seq is rejected (double tap on WRONG)", () => {
  const e = setup();
  e.state.config.turnsPerTeam = 3;
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, fg = giverOf(e, first);
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "turn");
  const seq = e.state.seq;
  e.dispatch(fg, { type: "turnResult", result: "wrong", seq });
  // other team now; burn its turns so first team plays twice in a row later
  e.dispatch(fg, { type: "turnResult", result: "wrong", seq }); // stale double tap
  assert.strictEqual(e.state.turnsUsed[first], 1);
  e.dispatch(fg, { type: "turnResult", result: "wrong" }); // no seq
  assert.strictEqual(e.state.turnsUsed[first], 1);
});

test("invalid turn result ignored; only active giver may answer", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, fg = giverOf(e, first);
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  const other = first === "red" ? "blue" : "red";
  e.dispatch(fg, { type: "turnResult", result: "banana", seq: e.state.seq });
  e.dispatch(giverOf(e, other), { type: "turnResult", result: "correct", seq: e.state.seq });
  e.dispatch(e.guesserOf(first).id, { type: "turnResult", result: "correct", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "turn");
  assert.strictEqual(e.state.turnsUsed[first], 0);
});

test("decision is locked once made", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, fg = giverOf(e, first);
  e.dispatch(fg, { type: "decision", choice: "skip", seq: e.state.seq });
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "decision");
});

test("both skip: word revealed to all, new word after exactly 3s", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, other = first === "red" ? "blue" : "red";
  const w1 = e.state.word, seq = e.state.seq;
  e.dispatch(giverOf(e, first), { type: "decision", choice: "skip", seq });
  assert.strictEqual(GE.viewFor(e.state, "a").word, null, "lone skip: still hidden");
  advance(2000);
  e.dispatch(giverOf(e, other), { type: "decision", choice: "skip", seq });
  // revealed immediately to guessers and spectators
  assert.ok(e.state.rerolling);
  assert.strictEqual(GE.viewFor(e.state, "a").word, w1);
  assert.strictEqual(GE.viewFor(e.state, "c").word, w1);
  assert.strictEqual(GE.viewFor(e.state, "spectator").word, w1);
  assert.strictEqual(e.state.deadline - Date.now(), 3000);
  // late taps can't act on the skipped word
  e.dispatch(giverOf(e, first), { type: "decision", choice: "play", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "decision");
  advance(2999);
  assert.strictEqual(e.state.word, w1, "not before 3s");
  advance(1);
  assert.ok(!e.state.rerolling);
  assert.notStrictEqual(e.state.word, w1, "new word at exactly 3s");
  assert.strictEqual(e.state.round, 1);
  assert.strictEqual(GE.viewFor(e.state, "a").word, null, "new word hidden again");
});

test("both skip reveal survives host restore with remaining time", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, other = first === "red" ? "blue" : "red";
  const seq = e.state.seq, w1 = e.state.word;
  e.dispatch(giverOf(e, first), { type: "decision", choice: "skip", seq });
  e.dispatch(giverOf(e, other), { type: "decision", choice: "skip", seq });
  advance(1000);
  const snap = JSON.parse(JSON.stringify(e.serialize()));
  engines.clear();
  const r = track(GE.restore(snap, () => {}));
  advance(1999);
  assert.strictEqual(r.state.word, w1);
  advance(1);
  assert.notStrictEqual(r.state.word, w1);
});

test("timeout defaults to play; turn timeout costs a turn but not a wrong", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam;
  advance(e.state.config.decisionSeconds * 1000);
  assert.strictEqual(e.state.phase, "turn");
  assert.strictEqual(e.state.currentTeam, first);
  advance(e.state.config.turnSeconds * 1000);
  assert.strictEqual(e.state.turnsUsed[first], 1);
  assert.strictEqual(e.state.wrongs[first], 0);
});

test("offline giver can't block next round", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, fg = giverOf(e, first);
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  e.dispatch(fg, { type: "turnResult", result: "correct", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "roundEnd");
  e.removePlayer("b"); // blue giver drops
  const g = first === "red" ? "host" : "host";
  e.dispatch("host", { type: "ready", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "decision");
  assert.strictEqual(e.state.round, 2);
});

test("giver drop while other is ready advances", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const fg = giverOf(e, e.state.firstGiverTeam);
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  e.dispatch(fg, { type: "turnResult", result: "correct", seq: e.state.seq });
  e.dispatch("host", { type: "ready", seq: e.state.seq });
  assert.strictEqual(e.state.phase, "roundEnd");
  e.removePlayer("b");
  assert.strictEqual(e.state.phase, "decision");
});

function playRound(e, result) {
  const fg = giverOf(e, e.state.firstGiverTeam);
  e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
  e.dispatch(fg, { type: "turnResult", result, seq: e.state.seq });
}

test("full game: scoring, halftime swap, final auto-advance, lobby reset", () => {
  const e = setup();
  e.dispatch("host", { type: "setConfig", config: { totalRounds: 6, fullPoints: 7, turnsPerTeam: 4 } });
  e.dispatch("host", { type: "start" });
  let expected = { red: 0, blue: 0 };
  for (let r = 1; r <= 6; r++) {
    assert.strictEqual(e.state.phase, "decision");
    assert.strictEqual(e.state.round, r);
    const first = e.state.firstGiverTeam, other = first === "red" ? "blue" : "red";
    const fg = giverOf(e, first);
    e.dispatch(fg, { type: "decision", choice: "play", seq: e.state.seq });
    e.dispatch(fg, { type: "turnResult", result: "wrong", seq: e.state.seq }); // first: 1 used
    e.dispatch(giverOf(e, other), { type: "turnResult", result: "correct", seq: e.state.seq });
    expected[other] += 7;
    assert.deepStrictEqual(e.state.scores, expected);
    assert.strictEqual(e.state.phase, "roundEnd");
    // ready from a guesser does nothing
    e.dispatch(e.guesserOf("red").id, { type: "ready", seq: e.state.seq });
    if (r < 6) {
      const seq = e.state.seq;
      e.dispatch(giverOf(e, "red"), { type: "ready", seq });
      e.dispatch(giverOf(e, "blue"), { type: "ready", seq });
      if (r === 3) {
        assert.strictEqual(e.state.phase, "halftime");
        assert.strictEqual(giverOf(e, "red"), "a");
        assert.strictEqual(giverOf(e, "blue"), "c");
        // a stale ready from the old giver (now guesser) is ignored
        e.dispatch("host", { type: "ready", seq });
        e.dispatch("host", { type: "ready", seq: e.state.seq });
        assert.strictEqual(e.state.phase, "halftime");
        e.dispatch("a", { type: "ready", seq: e.state.seq });
        e.dispatch("c", { type: "ready", seq: e.state.seq });
      }
      assert.strictEqual(e.state.pendingDecider, undefined);
    } else {
      e.dispatch(giverOf(e, "red"), { type: "ready", seq: e.state.seq }); // ignored on final
      assert.strictEqual(e.state.phase, "roundEnd");
      advance(e.state.config.roundEndSeconds * 1000);
      assert.strictEqual(e.state.phase, "gameEnd");
    }
  }
  assert.strictEqual(e.state.history.length, 6);
  e.removePlayer("c");
  e.dispatch("host", { type: "returnLobby" });
  assert.strictEqual(e.state.phase, "lobby");
  assert.ok(!e.state.players.c, "offline player pruned on return to lobby");
});

test("all turns exhausted: no score, points decrease per used turn", () => {
  const e = setup();
  e.dispatch("host", { type: "setConfig", config: { turnsPerTeam: 2, fullPoints: 7 } });
  e.dispatch("host", { type: "start" });
  const first = e.state.firstGiverTeam, other = first === "red" ? "blue" : "red";
  e.dispatch(giverOf(e, first), { type: "decision", choice: "pass", seq: e.state.seq });
  assert.strictEqual(e.state.currentTeam, other);
  for (let i = 0; i < 3; i++) e.dispatch(giverOf(e, e.state.currentTeam), { type: "turnResult", result: "wrong", seq: e.state.seq });
  // other:2 used, first:1 used -> first's turn, worth 6
  assert.strictEqual(e.state.currentTeam, first);
  e.dispatch(giverOf(e, first), { type: "turnResult", result: "correct", seq: e.state.seq });
  assert.strictEqual(e.state.scores[first], 6);

  const e2 = setup();
  e2.dispatch("host", { type: "setConfig", config: { turnsPerTeam: 1 } });
  e2.dispatch("host", { type: "start" });
  advance(e2.state.config.decisionSeconds * 1000);
  advance(e2.state.config.turnSeconds * 1000);
  advance(e2.state.config.turnSeconds * 1000);
  assert.strictEqual(e2.state.phase, "roundEnd");
  assert.strictEqual(e2.state.lastResult.scoringTeam, null);
});

test("serialize/restore mid-turn keeps timers (Durable Object restart)", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  e.dispatch(giverOf(e, e.state.firstGiverTeam), { type: "decision", choice: "play", seq: e.state.seq });
  advance(5000);
  const snap = JSON.parse(JSON.stringify(e.serialize()));
  engines.clear();
  const r = track(GE.restore(snap, () => {}));
  assert.strictEqual(r.state.phase, "turn");
  assert.ok(r.usedWords[r.state.word]);
  advance(r.state.config.turnSeconds * 1000 - 5001);
  assert.strictEqual(r.state.turnsUsed[snap.state.currentTeam], 0, "not early");
  advance(1);
  assert.strictEqual(r.state.turnsUsed[snap.state.currentTeam], 1);
});

test("host who drops hands host controls on after 20s; returning cancels", () => {
  const e = setup();
  e.removePlayer("host");
  advance(10000);
  e.addPlayer("host", "Hosty");
  advance(30000);
  assert.strictEqual(e.state.hostId, "host");
  e.removePlayer("host");
  advance(20000);
  assert.strictEqual(e.state.hostId, "a", "next connected player in join order");
  e.dispatch("a", { type: "setConfig", config: { turnSeconds: 20 } });
  assert.strictEqual(e.state.config.turnSeconds, 20, "new host can change settings");
  e.dispatch("host", { type: "setConfig", config: { turnSeconds: 25 } });
  assert.strictEqual(e.state.config.turnSeconds, 20, "old host no longer can");
});

test("leaving: lobby frees the seat at once; mid-game keeps the seat offline", () => {
  const e = setup();
  e.leave("c");
  assert.ok(!e.state.players.c);
  e.addPlayer("c", "C");
  e.dispatch("c", { type: "pickTeam", team: "blue", role: "guesser" });
  e.dispatch("host", { type: "start" });
  e.leave("c");
  assert.ok(e.state.players.c && !e.state.players.c.connected);
  e.leave("host");
  assert.notStrictEqual(e.state.hostId, "host", "host leaving mid-game hands off immediately");
});

test("kick: host only, never self, anyone in lobby, only spectators mid-game", () => {
  const e = setup();
  e.addPlayer("x", "Lurker");
  assert.strictEqual(e.kick("a", "x"), false, "non-host can't kick");
  assert.strictEqual(e.kick("host", "host"), false, "host can't kick self");
  assert.strictEqual(e.kick("host", "nobody"), false);
  assert.ok(e.kick("host", "c") && !e.state.players.c, "lobby: seated player removed");
  assert.ok(!e.state.order.includes("c"));
  e.addPlayer("c", "C");
  e.dispatch("c", { type: "pickTeam", team: "blue", role: "guesser" });
  e.dispatch("host", { type: "start" });
  assert.strictEqual(e.state.phase, "decision");
  assert.strictEqual(e.kick("host", "c"), false, "mid-game: seated player stays");
  assert.ok(e.kick("host", "x") && !e.state.players.x, "mid-game: spectator removed");
  // Kick via dispatch is ignored: the room handles it (so it can close sockets).
  e.addPlayer("y", "Y");
  e.dispatch("host", { type: "kick", id: "y" });
  assert.ok(e.state.players.y);
});

test("timers fire in order and only once", () => {
  const e = setup();
  e.dispatch("host", { type: "start" });
  const r = e.state.round;
  advance(e.state.config.decisionSeconds * 1000 + e.state.config.turnSeconds * 1000 * 3);
  assert.strictEqual(e.state.round, r);
  assert.ok(e.state.turnsUsed.red + e.state.turnsUsed.blue === 3, "exactly three timeouts");
});

test("words: 6249 unique, no repeats across many rounds", () => {
  assert.strictEqual(WORD_LIST.length, 6249);
  const e = track(new GE(() => {}));
  const seen = new Set();
  for (let i = 0; i < 6249; i++) { const w = e.pickWord(); assert.ok(!seen.has(w)); seen.add(w); }
});

console.log(`\n${passed} tests passed`);
