// Gorillas Online: lobby, rooms and relay for the browser game in ../index.html
// No dependencies. Runs on Node 18+ (the live copy runs in node:20-alpine).
// Put a reverse proxy in front: /gorillas/ws -> this server on port 3000, with WebSocket upgrade.
//
// The server owns rooms, turn order, scores and turn timeouts. The game itself runs in both
// browsers from the same seed. The thrower's browser reports the result of its shot.
'use strict';

const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ORIGINS = (process.env.ALLOWED_ORIGINS || 'https://busflicks.com,https://www.busflicks.com').split(',').map(s => s.trim()).filter(Boolean);
const MAX_PER_IP = Number(process.env.MAX_PER_IP || 8);
const MAX_ROOMS = 300;
const MAX_FRAME = 2048;
const TURN_BACKSTOP_MS = 60000;   // client enforces 45s, server gives slack for the shot animation
const RESULT_BACKSTOP_MS = 25000;
const ROUND_PAUSE_MS = 7000;      // explosion + victory dance in the browsers
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const ADJ = ['Mad', 'Big', 'Sly', 'Grim', 'Wild', 'Lazy', 'Tiny', 'Evil', 'Jolly', 'Dizzy', 'Funky', 'Salty', 'Moody', 'Sneaky', 'Rowdy', 'Gassy', 'Ripe'].filter(s => s.length <= 5);
const NOUN = ['Kong', 'Ape', 'Bongo', 'Koko', 'Bruno', 'Rocko', 'Chimp', 'Mojo', 'Gorbo', 'Banjo', 'Bobo', 'Gus'].filter(s => s.length <= 5);
const CODE_CHARS = 'BCDFGHJKLMNPQRSTVWXZ';

const players = new Map();   // id -> player
const rooms = new Map();     // code -> room
const ipCount = new Map();

const rnd = n => crypto.randomInt(n);
const pick = a => a[rnd(a.length)];
const randName = () => pick(ADJ) + pick(NOUN);
const newCode = () => { for (;;) { let c = ''; for (let i = 0; i < 4; i++) c += CODE_CHARS[rnd(CODE_CHARS.length)]; if (!rooms.has(c)) return c; } };
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------- minimal WebSocket ---------------- */
function frame(op, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeUInt32BE(0, 2); head.writeUInt32BE(len, 6); }
  return Buffer.concat([head, payload]);
}

class Conn {
  constructor(socket, ip) {
    this.socket = socket; this.ip = ip; this.buf = Buffer.alloc(0); this.frag = null;
    this.alive = true; this.lastSeen = Date.now(); this.tokens = 60; this.lastRefill = Date.now();
    this.onmessage = null; this.onclose = null;
    socket.on('data', d => this.data(d));
    socket.on('end', () => this.closed());
    socket.on('close', () => this.closed());
    socket.on('error', () => this.closed());
  }
  send(obj) { if (this.alive) { try { this.socket.write(frame(1, Buffer.from(JSON.stringify(obj)))); } catch (e) {} } }
  close(code = 1000) { if (!this.alive) return; try { const b = Buffer.alloc(2); b.writeUInt16BE(code); this.socket.write(frame(8, b)); } catch (e) {} this.socket.end(); this.closed(); }
  closed() { if (!this.alive) return; this.alive = false; try { this.socket.destroy(); } catch (e) {} if (this.onclose) this.onclose(); }
  data(d) {
    this.lastSeen = Date.now();
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > MAX_FRAME * 4) return this.close(1009);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; if (b.readUInt32BE(2)) return this.close(1009); len = b.readUInt32BE(6); off = 10; }
      if (!masked) return this.close(1002);
      if (len > MAX_FRAME) return this.close(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.slice(off, off + 4); off += 4;
      const p = Buffer.alloc(len);
      for (let i = 0; i < len; i++) p[i] = b[off + i] ^ mask[i & 3];
      this.buf = b.slice(off + len);
      if (op === 8) return this.close(1000);
      if (op === 9) { this.socket.write(frame(10, p)); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 0) {
        if (op === 1) this.frag = [];
        if (!this.frag) return this.close(1002);
        this.frag.push(p);
        if (fin) { const s = Buffer.concat(this.frag).toString('utf8'); this.frag = null; this.message(s); }
      }
    }
  }
  message(s) {
    const now = Date.now();
    this.tokens = Math.min(60, this.tokens + (now - this.lastRefill) / 1000 * 20); this.lastRefill = now;
    if (this.tokens < 1) return;
    this.tokens--;
    let m; try { m = JSON.parse(s); } catch (e) { return; }
    if (m && typeof m === 'object' && typeof m.t === 'string' && this.onmessage) this.onmessage(m);
  }
}

/* ---------------- game logic ---------------- */
const other = p => 3 - p;
const num = (v, lo, hi, d) => { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

function sendTo(pl, obj) { if (pl && pl.conn) pl.conn.send(obj); }
function inRoom(room, fn) { room.players.forEach((pl, i) => { if (pl) fn(pl, i + 1); }); }
function roomInfo(room) {
  return { t: 'room', code: room.code, rounds: room.rounds, gravity: room.gravity, public: room.public, state: room.state, names: room.players.map(p => p ? p.name : null), you: 0 };
}

let lobbyTimer = null;
function lobbyDirty() {
  if (lobbyTimer) return;
  lobbyTimer = setTimeout(() => {
    lobbyTimer = null;
    const list = [];
    for (const r of rooms.values()) if (r.public && r.state === 'waiting' && !r.quick) list.push({ code: r.code, host: r.players[0].name, rounds: r.rounds, gravity: r.gravity });
    const playing = [...rooms.values()].filter(r => r.state === 'playing').length;
    const msg = { t: 'rooms', rooms: list.slice(0, 50), online: players.size, playing };
    for (const pl of players.values()) if (pl.lobby) sendTo(pl, msg);
  }, 250);
}

function createRoom(pl, opts) {
  if (rooms.size >= MAX_ROOMS) return sendTo(pl, { t: 'err', msg: 'Too many rooms right now. Try again in a minute.' });
  leaveRoom(pl, true);
  const room = {
    code: newCode(), public: !!opts.public, quick: !!opts.quick,
    rounds: Math.round(num(opts.rounds, 1, 10, 3)), gravity: Math.round(num(opts.gravity, 1, 50, 9.8) * 10) / 10,
    players: [pl, null], state: 'waiting', wins: [0, 0, 0], g: 0, next: 1, n: 0, seeds: [], timer: null, awaiting: null, rematch: new Set(), turnP: 0
  };
  rooms.set(room.code, room); pl.room = room; pl.seat = 1;
  sendTo(pl, Object.assign(roomInfo(room), { you: 1 }));
  lobbyDirty();
  log('room', room.code, 'created by', pl.name, room.public ? 'public' : 'private', room.quick ? 'quick' : '');
  return room;
}

function joinRoom(pl, room) {
  if (!room || room.state !== 'waiting' || room.players[1]) return sendTo(pl, { t: 'err', msg: 'That room is not open anymore.' });
  if (room.players[0] === pl) return;
  leaveRoom(pl, true);
  room.players[1] = pl; pl.room = room; pl.seat = 2;
  log('room', room.code, pl.name, 'joined');
  startGame(room);
  lobbyDirty();
}

function startGame(room) {
  clearTimeout(room.timer);
  room.state = 'playing'; room.wins = [0, 0, 0]; room.g = 0; room.next = 1; room.n = 0; room.awaiting = null; room.rematch.clear();
  room.seeds = Array.from({ length: room.rounds }, () => rnd(2 ** 31));
  const names = room.players.map(p => p.name);
  inRoom(room, (pl, seat) => sendTo(pl, { t: 'start', you: seat, names, rounds: room.rounds, gravity: room.gravity, seeds: room.seeds, code: room.code }));
  setTimeout(() => { if (room.state === 'playing') sendTurn(room); }, 1200);
}

function sendTurn(room) {
  if (room.state !== 'playing') return;
  clearTimeout(room.timer);
  room.n++; room.turnP = room.next; room.awaiting = 'shot';
  const n = room.n;
  inRoom(room, pl => sendTo(pl, { t: 'turn', n, p: room.turnP, g: room.g, wins: room.wins, seconds: 45 }));
  room.timer = setTimeout(() => skipTurn(room, n), TURN_BACKSTOP_MS);
}

function skipTurn(room, n) {
  if (room.state !== 'playing' || room.n !== n || room.awaiting !== 'shot') return;
  clearTimeout(room.timer);
  const p = room.turnP;
  room.awaiting = null;
  inRoom(room, pl => sendTo(pl, { t: 'skip', n, p }));
  room.next = other(p);
  setTimeout(() => sendTurn(room), 900);
}

function processResult(room, p, hit) {
  room.awaiting = null;
  room.next = other(p);
  if (!hit) return setTimeout(() => sendTurn(room), 400);
  const w = hit === p ? other(p) : p;     // hit yourself and the other gorilla scores
  room.wins[w]++;
  const g = room.g; room.g++;
  inRoom(room, pl => sendTo(pl, { t: 'round_end', winner: w, wins: room.wins, g }));
  room.timer = setTimeout(() => {
    if (room.state !== 'playing') return;
    if (room.g >= room.rounds) {
      room.state = 'over'; room.rematch.clear();
      const winner = room.wins[1] === room.wins[2] ? 0 : (room.wins[1] > room.wins[2] ? 1 : 2);
      inRoom(room, pl => sendTo(pl, { t: 'game_over', wins: room.wins, winner }));
      lobbyDirty();
    } else sendTurn(room);
  }, ROUND_PAUSE_MS);
}

function leaveRoom(pl, silent) {
  const room = pl.room;
  if (!room) return;
  pl.room = null; pl.seat = 0;
  const idx = room.players.indexOf(pl);
  if (idx >= 0) room.players[idx] = null;
  const rest = room.players.find(Boolean);
  clearTimeout(room.timer);
  if (rest) {
    if (room.state === 'playing' || room.state === 'over') sendTo(rest, { t: 'left', name: pl.name, playing: room.state === 'playing' });
    rest.room = null; rest.seat = 0;
  }
  rooms.delete(room.code);
  room.state = 'closed';
  lobbyDirty();
  if (!silent) log('room', room.code, 'closed');
}

function handle(pl, m) {
  switch (m.t) {
    case 'lobby': pl.lobby = !!m.on; if (pl.lobby) { lobbyDirty(); } return;
    case 'ping': return sendTo(pl, { t: 'pong' });
    case 'reroll': if (!pl.room) { pl.name = randName(); sendTo(pl, { t: 'name', name: pl.name }); } return;
    case 'create': if (pl.room && pl.room.state === 'playing') return; return createRoom(pl, m);
    case 'join': {
      if (pl.room && pl.room.state === 'playing') return;
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      return joinRoom(pl, rooms.get(code));
    }
    case 'quick': {
      if (pl.room && pl.room.state === 'playing') return;
      let found = null;
      for (const r of rooms.values()) if (r.public && r.state === 'waiting' && !r.players[1] && r.players[0] !== pl) { found = r; break; }
      if (found) return joinRoom(pl, found);
      return createRoom(pl, { public: true, quick: true, rounds: 3, gravity: 9.8 });
    }
    case 'leave': return leaveRoom(pl);
    case 'rematch': {
      const room = pl.room;
      if (!room || room.state !== 'over' || !room.players[1]) return;
      room.rematch.add(pl.seat);
      sendTo(room.players[other(pl.seat) - 1], { t: 'rematch' });
      if (room.rematch.size === 2) startGame(room);
      return;
    }
    case 'shot': {
      const room = pl.room;
      if (!room || room.state !== 'playing' || room.awaiting !== 'shot' || m.n !== room.n || pl.seat !== room.turnP) return;
      clearTimeout(room.timer);
      room.awaiting = 'result';
      const a = num(m.a, 0, 360, 0), v = num(m.v, 0, 9999, 0);
      sendTo(room.players[other(pl.seat) - 1], { t: 'shot', n: room.n, p: pl.seat, a, v });
      const n = room.n;
      room.timer = setTimeout(() => { if (room.state === 'playing' && room.n === n && room.awaiting === 'result') processResult(room, room.turnP, 0); }, RESULT_BACKSTOP_MS);
      return;
    }
    case 'result': {
      const room = pl.room;
      if (!room || room.state !== 'playing' || room.awaiting !== 'result' || m.n !== room.n || pl.seat !== room.turnP) return;
      clearTimeout(room.timer);
      const hit = [0, 1, 2].includes(m.hit) ? m.hit : 0;
      sendTo(room.players[other(pl.seat) - 1], { t: 'result', n: room.n, hit });
      return processResult(room, pl.seat, hit);
    }
    case 'skip': {
      const room = pl.room;
      if (!room || pl.seat !== room.turnP) return;
      return skipTurn(room, m.n);
    }
  }
}

/* ---------------- http + upgrade ---------------- */
const server = http.createServer((req, res) => {
  if (req.url.endsWith('/health') || req.url.endsWith('/stats')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, online: players.size, rooms: rooms.size }));
  }
  res.writeHead(404); res.end();
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const origin = req.headers.origin;
  const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || socket.remoteAddress || '');
  const localOk = origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) && !req.headers['cf-connecting-ip'];
  if (!key || (origin && !ORIGINS.includes(origin) && !localOk) || (ipCount.get(ip) || 0) >= MAX_PER_IP) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return socket.destroy();
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  ipCount.set(ip, (ipCount.get(ip) || 0) + 1);
  const conn = new Conn(socket, ip);
  const id = crypto.randomBytes(6).toString('hex');
  const pl = { id, name: randName(), conn, room: null, seat: 0, lobby: false };
  players.set(id, pl);
  conn.onmessage = m => { try { handle(pl, m); } catch (e) { log('handler error', e.message); } };
  conn.onclose = () => {
    leaveRoom(pl, true); players.delete(id);
    const c = (ipCount.get(ip) || 1) - 1; if (c <= 0) ipCount.delete(ip); else ipCount.set(ip, c);
    lobbyDirty();
  };
  conn.send({ t: 'welcome', id, name: pl.name, online: players.size });
  lobbyDirty();
});

setInterval(() => {
  const now = Date.now();
  for (const pl of players.values()) {
    if (now - pl.conn.lastSeen > 70000) { pl.conn.close(1001); continue; }
    try { pl.conn.socket.write(frame(9, Buffer.from('p'))); } catch (e) {}
  }
}, 25000);

server.listen(PORT, () => log('gorillas server on', PORT));
