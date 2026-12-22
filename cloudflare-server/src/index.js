// Round rules, server-authoritative (server.js carries the same logic for local development: keep the two in sync).
const FREEZE_MS = 3000;       // orientation freeze at the start of a round
const LIVE_MS = 115000;       // 1:55 of live play
const END_MS = 7000;          // result screen before the next round
const START_DELAY_MS = 3500;  // match_start -> round 1 (clients enter the game in between)
const WIN_ROUNDS = 8;         // first team to 8 round wins takes the match
const BOMB_MS = 40000;        // C4 timer
const DEFUSE_MS = 5000;       // CT defuse (with kit)
const BLAST_RADIUS = 26;      // metres
const EMPTY_ROOM_MS = 120000; // an empty room survives this long, so a dropped connection does not destroy it

/** Room codes are typed by hand, often on a phone: trim, drop separators, accept Persian / Arabic-Indic digits. */
function normalizeCode(raw) {
  const digits = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9',
                   '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
  return String(raw ?? '').replace(/[۰-۹٠-٩]/g, (c) => digits[c]).replace(/[^0-9a-zA-Z]/g, '').toUpperCase();
}

const HIT_DAMAGE = {
  ak47: { head: 144, chest: 36, stomach: 45, arm: 36, leg: 27 },
  awp:  { head: 460, chest: 115, stomach: 144, arm: 115, leg: 86 }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname !== '/ws') {
      return Response.json({ status: 'online' });
    }

    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    const id = env.GAME_ROOM.idFromName('global');
    return env.GAME_ROOM.get(id).fetch(request);
  }
};

export class GameRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.rooms = new Map();
    this.clients = new Map();
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    const client = pair[0];
    const ws = pair[1];

    ws.accept();

    ws.addEventListener('message', event => {
      this.message(ws, event.data);
    });

    ws.addEventListener('close', () => this.removePlayer(ws));
    ws.addEventListener('error', () => this.removePlayer(ws));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  send(ws, data) {
    try {
      if (ws.readyState === 1) ws.send(JSON.stringify(data));
    } catch {}
  }

  broadcast(room) {
    const players = [...room.players.values()].map(p => ({
      id: p.id,
      name: p.name,
      team: p.team,
      ready: p.ready,
      hp: p.hp ?? 100,
      alive: p.alive ?? true,
      weapon: p.weapon ?? 'ak47',
      kills: p.kills ?? 0,
      deaths: p.deaths ?? 0,
      position: p.position
    }));

    for (const p of room.players.values()) {
      this.send(p.ws, {
        type: 'room_state',
        code: room.code,
        hostId: room.hostId,
        started: room.started,
        score: room.score || { t: 0, ct: 0 },
        players
      });
    }
  }

  sendAll(room, data) {
    for (const p of room.players.values()) this.send(p.ws, data);
  }

  clearRoomTimer(room) {
    if (room.timer) { clearTimeout(room.timer); room.timer = null; }
  }

  /** Reset everybody for a new round and publish the official clock (round_sync). Clients restart on every new roundNumber. */
  startRound(room) {
    this.clearRoomTimer(room);
    if (!room.started) return;
    const now = Date.now();
    room.roundNumber = (room.roundNumber || 0) + 1;
    room.phase = 'freeze';
    room.roundStartAt = now;
    room.freezeUntil = now + FREEZE_MS;
    room.roundEndsAt = now + FREEZE_MS + LIVE_MS;

    for (const p of room.players.values()) { p.hp = 100; p.alive = true; }

    this.resetBomb(room); const carrierId = this.pickCarrier(room);

    this.sendAll(room, {
      type: 'round_sync',
      roundNumber: room.roundNumber,
      serverTime: now,
      roundStartAt: room.roundStartAt,
      freezeUntil: room.freezeUntil,
      roundEndsAt: room.roundEndsAt,
      bombCarrierId: carrierId,
    score: room.score
    });
    for (const p of room.players.values()) {
      this.sendAll(room, { type: 'player_state_update', id: p.id, hp: 100, alive: true, weapon: p.weapon || 'ak47' });
    }
    this.broadcast(room);

    room.timer = setTimeout(() => {
      room.phase = 'live';
      room.timer = setTimeout(() => this.endRound(room, 'CT', 'Time ran out'), LIVE_MS);
    }, FREEZE_MS);
  }

  endRound(room, winner, reason) {
    if (!room.started || room.phase === 'over' || room.phase === 'idle') return;
    this.clearRoomTimer(room);
    room.phase = 'over';
    const key = winner === 'T' ? 't' : 'ct';
    room.score[key]++;
    const now = Date.now();
    this.sendAll(room, { type: 'round_end', roundNumber: room.roundNumber, winner, reason, score: room.score, nextRoundAt: now + END_MS, serverTime: now });
    if (room.score[key] >= WIN_ROUNDS) {
      room.timer = setTimeout(() => this.endMatch(room, winner, 'Match over'), 1500);
      return;
    }
    room.timer = setTimeout(() => this.startRound(room), END_MS);
  }

  endMatch(room, winner, reason) {
    this.clearRoomTimer(room);
    if (!room.started) return;
    room.started = false; room.phase = 'idle'; this.resetBomb(room);
    this.sendAll(room, { type: 'match_end', winner, reason, score: room.score });
    room.score = { t: 0, ct: 0 }; room.roundNumber = 0;
    for (const p of room.players.values()) { p.ready = false; p.hp = 100; p.alive = true; p.kills = 0; p.deaths = 0; }
    this.broadcast(room);
  }

  
  checkTeamsPresent(room) {
    if (!room.started) return;
    const teams = new Set([...room.players.values()].map((p) => p.team));
    if (!teams.has('T') && teams.has('CT')) this.endMatch(room, 'CT', 'Opponents left');
    else if (!teams.has('CT') && teams.has('T')) this.endMatch(room, 'T', 'Opponents left');
    else if (!teams.size) this.clearRoomTimer(room);
  }

  assignTeam(room) {
    const players = [...room.players.values()];
    const t = players.filter(p => p.team === 'T').length;
    const ct = players.filter(p => p.team === 'CT').length;

    if (t >= 6 && ct >= 6) return null;
    if (t >= 6) return 'CT';
    if (ct >= 6) return 'T';

    return t <= ct ? 'T' : 'CT';
  }

  ctxOf(ws) {
    const info = this.clients.get(ws); if (!info) return null;
    const room = this.rooms.get(info.code); const player = room?.players.get(info.id);
    return player ? { room, player } : null;
  }

  deleteRoom(code) { this.rooms.delete(code); }

  // ---- bomb, empty-room grace, round-end rules (shared logic: the Node dev server and the Worker carry the same text) -------------
  resetBomb(room) {
    room.bomb = { planted: false, carrierId: null, plantedAt: 0, pos: null, yaw: 0, defuserId: null, defuseStart: 0 };
  }

  /** One random living T carries the C4 (null when there is none). */
  pickCarrier(room) {
    if (!room.bomb) this.resetBomb(room);
    const ts = [...room.players.values()].filter(p => p.team === 'T' && p.alive !== false);
    room.bomb.carrierId = ts.length ? ts[Math.floor(Math.random() * ts.length)].id : null;
    return room.bomb.carrierId;
  }

  /** A player just died or left: C4 / defuse bookkeeping, then the round check. */
  onPlayerDown(room, player) {
    const b = room.bomb;
    if (b && b.defuserId === player.id) { b.defuserId = null; this.sendAll(room, { type: 'bomb_defuse_stop', id: player.id }); }
    if (b && !b.planted && b.carrierId === player.id && room.started && (room.phase === 'live' || room.phase === 'freeze')) {
      this.sendAll(room, { type: 'bomb_carrier', id: this.pickCarrier(room) });        // the C4 passes to another living T
    }
    this.checkRoundEnd(room);
  }

  handleBombPlant(ws, msg) {
    const c = this.ctxOf(ws); if (!c) return;
    const { room, player } = c, b = room.bomb;
    if (!room.started || room.phase !== 'live' || !b || b.planted) return;
    if (player.team !== 'T' || player.alive === false || b.carrierId !== player.id) return;
    const { x, y, z } = msg;
    if (![x, y, z].every(Number.isFinite)) return;
    const yaw = Number.isFinite(msg.yaw) ? msg.yaw : 0;
    this.clearRoomTimer(room);
    room.phase = 'planted';
    Object.assign(b, { planted: true, plantedAt: Date.now(), pos: { x, y, z }, yaw, carrierId: null, defuserId: null });
    this.sendAll(room, { type: 'bomb_planted', x, y, z, yaw, planterId: player.id, timeLeft: BOMB_MS, serverTime: Date.now() });
    room.timer = setTimeout(() => this.explodeBomb(room), BOMB_MS);
  }

  /** msg.state: 'start' | 'stop' | 'done'. A CT must really hold the defuse for DEFUSE_MS (the server times it, not the client). */
  handleBombDefuse(ws, msg) {
    const c = this.ctxOf(ws); if (!c) return;
    const { room, player } = c, b = room.bomb;
    if (!room.started || room.phase !== 'planted' || !b || !b.planted) return;
    if (player.team !== 'CT' || player.alive === false) return;
    const now = Date.now();
    if (msg.state === 'start') {
      b.defuserId = player.id; b.defuseStart = now;
      this.sendAll(room, { type: 'bomb_defuse_start', id: player.id, name: player.name });
    } else if (msg.state === 'stop') {
      if (b.defuserId === player.id) { b.defuserId = null; this.sendAll(room, { type: 'bomb_defuse_stop', id: player.id }); }
    } else if (msg.state === 'done') {
      if (b.defuserId !== player.id || now - b.defuseStart < DEFUSE_MS - 800) return;   // latency margin, not a shortcut
      this.clearRoomTimer(room);
      b.planted = false; b.defuserId = null;
      this.sendAll(room, { type: 'bomb_defused', id: player.id, name: player.name });
      this.endRound(room, 'CT', 'Bomb defused');
    }
  }

  explodeBomb(room) {
    const b = room.bomb;
    if (!room.started || room.phase !== 'planted' || !b || !b.planted) return;
    const pos = b.pos;
    b.planted = false;
    this.sendAll(room, { type: 'bomb_exploded', x: pos.x, y: pos.y, z: pos.z });
    this.endRound(room, 'T', 'Target bombed');                     // the result first, then the blast damage (a blast victim must not read as an elimination)
    for (const p of room.players.values()) {
      if (p.alive === false || !p.position) continue;
      const d = Math.max(0, Math.hypot(p.position.x - pos.x, p.position.y - pos.y, p.position.z - pos.z) - 0.6);
      if (d >= BLAST_RADIUS) continue;
      const dmg = Math.round(500 * Math.pow(1 - d / BLAST_RADIUS, 1.6));
      if (dmg <= 0) continue;
      p.hp = Math.max(0, (p.hp ?? 100) - dmg); p.alive = p.hp > 0;
      this.sendAll(room, { type: 'player_damaged', id: p.id, hp: p.hp, alive: p.alive, weapon: 'c4', part: 'chest', damage: dmg, attackerId: null, attackerName: 'C4' });
      if (!p.alive) {
        p.deaths = (p.deaths || 0) + 1;
        this.sendAll(room, { type: 'player_died', id: p.id, attackerId: null, attackerName: 'C4', victimName: p.name, weapon: 'c4' });
      }
    }
    this.broadcast(room);
  }

  /** Live round: over when one side has nobody left standing. After the plant the T side's wipe-out no longer ends it: the C4 decides. */
  checkRoundEnd(room) {
    if (!room.started || (room.phase !== 'live' && room.phase !== 'planted')) return;
    const alive = { T: 0, CT: 0 };
    for (const p of room.players.values()) if (p.alive !== false) alive[p.team]++;
    const planted = room.phase === 'planted';
    if (alive.T === 0 && alive.CT === 0) this.endRound(room, planted ? 'T' : 'CT', 'Round draw');
    else if (alive.CT === 0) this.endRound(room, 'T', 'Counter-Terrorists eliminated');
    else if (alive.T === 0 && !planted) this.endRound(room, 'CT', 'Terrorists eliminated');
  }

  /** An emptied room (everybody's socket dropped for a moment, e.g. a phone changing network) stays joinable for a while. */
  scheduleRoomCleanup(room) {
    if (room.emptyTimer) clearTimeout(room.emptyTimer);
    room.emptyTimer = setTimeout(() => { if (room.players.size === 0) this.deleteRoom(room.code); }, EMPTY_ROOM_MS);
  }


  removePlayer(ws) {
    const info = this.clients.get(ws);
    if (!info) return;

    this.clients.delete(ws);
    const room = this.rooms.get(info.code);
    if (!room) return;

    room.players.delete(info.id);
    this.sendAll(room, { type: 'player_left', id: info.id });

    if (room.players.size && room.hostId === info.id) {
      room.hostId = room.players.keys().next().value;     // the match goes on under a new host; only the lobby needs one
    }

    if (room.players.size === 0) {
      this.clearRoomTimer(room); room.started = false; room.phase = 'idle'; room.score = { t: 0, ct: 0 }; room.roundNumber = 0; this.resetBomb(room);
      this.scheduleRoomCleanup(room);
    } else {
      this.broadcast(room);
      this.checkTeamsPresent(room);
      this.onPlayerDown(room, { id: info.id });
    }
  }

  joinRoom(ws, room, name) {
    if (room.players.size >= 12) {
      return this.send(ws, { type: 'error', message: 'Room is full' });
    }

    const team = this.assignTeam(room);
    if (!team) {
      return this.send(ws, { type: 'error', message: 'Teams are full' });
    }

    const id = crypto.randomUUID().replaceAll('-', '').slice(0, 16);

    const player = {
      id,
      name: String(name || 'Player').trim().slice(0, 16) || 'Player',
      team,
      ws,
      position: null,
      ready: false,
      lastMoveAt: 0,
      lastHitAt: 0,
      hp: 100,
      alive: true,
      kills: 0,
      deaths: 0,
      weapon: 'ak47'
    };

    room.players.set(id, player);
    if (!room.hostId) room.hostId = id;
    this.clients.set(ws, { code: room.code, id });

    this.send(ws, { type: 'joined', id, code: room.code, team });
    this.broadcast(room);
  }

  handlePosition(ws, msg) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    const player = room?.players.get(info.id);
    if (!player) return;

    const now = Date.now();
    if (now - player.lastMoveAt < 30) return;

    const { x, y, z, yaw, pitch } = msg;
    if (![x, y, z, yaw, pitch].every(Number.isFinite)) return;
    const weapon = typeof msg.weapon === 'string' && /^[a-zA-Z0-9_-]{1,24}$/.test(msg.weapon) ? msg.weapon : player.weapon;
    const crouch = msg.crouch === true;

    if (
      Math.abs(x) > 200 ||
      Math.abs(y) > 100 ||
      Math.abs(z) > 200 ||
      Math.abs(yaw) > 1000 ||
      Math.abs(pitch) > Math.PI
    ) return;

    player.lastMoveAt = now;
    player.weapon = weapon;
    player.position = { x, y, z, yaw, pitch, weapon, crouch };

    for (const other of room.players.values()) {
      if (other.id !== player.id) {
        this.send(other.ws, {
          type: 'player_moved',
          id: player.id,
          position: player.position
        });
      }
    }
  }

  handlePlayerState(ws, msg) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    const player = room?.players.get(info.id);
    if (!player || !room.started) return;

    const hp = Number(msg.hp);
    const alive = msg.alive;
    const weapon = String(msg.weapon || '');

    if (!Number.isFinite(hp) || hp < 0 || hp > 100) return;
    if (typeof alive !== 'boolean') return;
    if (!/^[a-zA-Z0-9_-]{1,24}$/.test(weapon)) return;

    const wasAlive = player.alive;
    player.hp = Math.min(player.hp ?? 100, hp);
    player.alive = wasAlive && alive && player.hp > 0;
    player.weapon = weapon;
    if (wasAlive && !player.alive) player.deaths = (player.deaths || 0) + 1;

    if (wasAlive && !alive) {
      for (const other of room.players.values()) {
        if (other.id !== player.id) {
          this.send(other.ws, {
            type: 'player_died',
            id: player.id,
            hp: 0,
            alive: false,
            weapon
          });
        }
      }
    }

    for (const other of room.players.values()) {
      if (other.id !== player.id) {
        this.send(other.ws, {
          type: 'player_state_update',
          id: player.id,
          hp: player.hp,
          alive: player.alive,
          weapon: player.weapon
        });
      }
    }

    if (wasAlive && !player.alive) { this.broadcast(room); this.onPlayerDown(room, player); }
  }

  handlePlayerHit(ws, msg) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    const attacker = room?.players.get(info.id);
    const target = room?.players.get(String(msg.targetId || ''));

    if (!room?.started || !attacker || !target) return;
    if (attacker.id === target.id || attacker.team === target.team) return;
    if (!attacker.alive || !target.alive) return;
    if (room.phase !== 'live' && room.phase !== 'planted') return;                      // no damage in the freeze / between rounds

    const now = Date.now();
    if (now - (attacker.lastHitAt || 0) < 80) return;

    const weapon = String(msg.weapon || '');
    const part = String(msg.part || 'chest');
    const melee = msg.melee === true;

    let damage;

    if (melee) {
      if (weapon !== 'knife') return;
      damage = msg.kind === 'secondary' ? 65 : 40;
    } else {
      if (!HIT_DAMAGE[weapon] || !Object.hasOwn(HIT_DAMAGE[weapon], part)) return;
      damage = HIT_DAMAGE[weapon][part];
    }

    attacker.lastHitAt = now;
    target.hp = Math.max(0, (target.hp ?? 100) - damage);
    target.alive = target.hp > 0;

    const update = {
      type: 'player_damaged',
      id: target.id,
      hp: target.hp,
      alive: target.alive,
      weapon,
      part,
      damage,
      attackerId: attacker.id,
      attackerName: attacker.name
    };

    for (const player of room.players.values()) this.send(player.ws, update);

    if (!target.alive) {
      attacker.kills = (attacker.kills || 0) + 1;
      target.deaths = (target.deaths || 0) + 1;
      for (const player of room.players.values()) {
        this.send(player.ws, {
          type: 'player_died',
          id: target.id,
          attackerId: attacker.id,
          attackerName: attacker.name,
          victimName: target.name,
          weapon,
          part
        });
      }
      this.broadcast(room);
      this.onPlayerDown(room, target);
    }
  }

  handleReady(ws, ready) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    const player = room?.players.get(info.id);

    if (!player || room.started || player.id === room.hostId) return;

    player.ready = !!ready;
    this.broadcast(room);
  }

  handleStart(ws) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    if (!room || info.id !== room.hostId || room.started) return;

    const others = [...room.players.values()].filter(p => p.id !== room.hostId);
    if (!others.length || !others.every(p => p.ready)) {
      return this.send(ws, {
        type: 'error',
        message: 'Waiting for all players to be ready.'
      });
    }

    room.started = true;
    room.startAt = Date.now() + 3000;
    room.score = { t: 0, ct: 0 };
    room.roundNumber = 0;
    room.phase = 'idle';
    for (const p of room.players.values()) { p.hp = 100; p.alive = true; p.kills = 0; p.deaths = 0; }
    this.broadcast(room);
    this.clearRoomTimer(room);
    room.timer = setTimeout(() => this.startRound(room), START_DELAY_MS);

    for (const p of room.players.values()) {
      this.send(p.ws, { type: 'match_start', startAt: room.startAt });
    }
  }

  message(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 4096) {
      return this.send(ws, { type: 'error', message: 'Invalid message' });
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.send(ws, { type: 'error', message: 'Invalid message' });
    }

    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ping') return this.send(ws, { type: 'pong' });

    if (this.clients.has(ws)) {
      if (msg.type === 'position') this.handlePosition(ws, msg);
      else if (msg.type === 'player_hit') this.handlePlayerHit(ws, msg);
      else if (msg.type === 'player_state') this.handlePlayerState(ws, msg);
      else if (msg.type === 'ready') this.handleReady(ws, msg.ready);
      else if (msg.type === 'start_match') this.handleStart(ws);
      else if (msg.type === 'bomb_plant') this.handleBombPlant(ws, msg);
      else if (msg.type === 'bomb_defuse') this.handleBombDefuse(ws, msg);
      return;
    }

    if (msg.type === 'create') {
      let code;
      do {
        const bytes = crypto.getRandomValues(new Uint8Array(3));
        code = [...bytes].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
      } while (this.rooms.has(code));

      const room = {
        code,
        players: new Map(),
        hostId: null,
        started: false,
        startAt: null,
        score: { t: 0, ct: 0 },
        phase: 'idle',
        roundNumber: 0,
        bomb: null, emptyTimer: null, timer: null
      };

      this.rooms.set(code, room);
      this.joinRoom(ws, room, msg.name);
      return;
    }

    if (msg.type === 'join') {
      const code = normalizeCode(msg.code);
      const room = this.rooms.get(code);

      if (!room) {
        return this.send(ws, { type: 'error', message: 'Room not found' });
      }

      if (room.started) {
        return this.send(ws, { type: 'error', message: 'Match already started' });
      }

      if (room.emptyTimer) { clearTimeout(room.emptyTimer); room.emptyTimer = null; }

      this.joinRoom(ws, room, msg.name);
    }
  }
}
