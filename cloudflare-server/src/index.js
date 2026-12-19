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
      position: p.position
    }));

    for (const p of room.players.values()) {
      this.send(p.ws, {
        type: 'room_state',
        code: room.code,
        hostId: room.hostId,
        started: room.started,
        players
      });
    }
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

  removePlayer(ws) {
    const info = this.clients.get(ws);
    if (!info) return;

    this.clients.delete(ws);
    const room = this.rooms.get(info.code);
    if (!room) return;

    room.players.delete(info.id);

    if (room.players.size && room.hostId === info.id) {
      room.hostId = room.players.keys().next().value;
      room.started = false;
      for (const p of room.players.values()) p.ready = false;
    }

    if (!room.players.size) this.rooms.delete(room.code);
    else this.broadcast(room);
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
    if (now - player.lastMoveAt < 50) return;

    const { x, y, z, yaw, pitch } = msg;
    if (![x, y, z, yaw, pitch].every(Number.isFinite)) return;

    if (
      Math.abs(x) > 200 ||
      Math.abs(y) > 100 ||
      Math.abs(z) > 200 ||
      Math.abs(yaw) > 1000 ||
      Math.abs(pitch) > Math.PI
    ) return;

    player.lastMoveAt = now;
    player.position = { x, y, z, yaw, pitch };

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
  }

  handlePlayerHit(ws, msg) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    const attacker = room?.players.get(info.id);
    const target = room?.players.get(String(msg.targetId || ''));

    if (!room?.started || !attacker || !target) return;
    if (attacker.id === target.id || attacker.team === target.team) return;
    if (!attacker.alive || !target.alive) return;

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
      attackerId: attacker.id
    };

    for (const player of room.players.values()) this.send(player.ws, update);

    if (!target.alive) {
      for (const player of room.players.values()) {
        this.send(player.ws, {
          type: 'player_died',
          id: target.id,
          attackerId: attacker.id,
          weapon
        });
      }
    }
  }

  handleRoundBegin(ws) {
    const info = this.clients.get(ws);
    const room = info && this.rooms.get(info.code);
    if (!room || !room.started || room.hostId !== info.id) return;

    const now = Date.now();
    room.roundNumber = (room.roundNumber || 0) + 1;
    room.roundStartAt = now;
    room.freezeUntil = now + 3000;
    room.roundEndsAt = now + 118000;

    for (const p of room.players.values()) {
      p.hp = 100;
      p.alive = true;
    }

    for (const p of room.players.values()) {
      this.send(p.ws, {
        type: 'round_sync',
        roundNumber: room.roundNumber,
        serverTime: now,
        roundStartAt: room.roundStartAt,
        freezeUntil: room.freezeUntil,
        roundEndsAt: room.roundEndsAt
      });

      this.send(p.ws, {
        type: 'player_state_update',
        id: p.id,
        hp: 100,
        alive: true,
        weapon: p.weapon || 'ak47'
      });
    }

    this.broadcast(room);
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
    this.broadcast(room);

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

    if (this.clients.has(ws)) {
      if (msg.type === 'begin_round') this.handleRoundBegin(ws);
      else if (msg.type === 'position') this.handlePosition(ws, msg);
      else if (msg.type === 'player_hit') this.handlePlayerHit(ws, msg);
      else if (msg.type === 'player_state') this.handlePlayerState(ws, msg);
      else if (msg.type === 'ready') this.handleReady(ws, msg.ready);
      else if (msg.type === 'start_match') this.handleStart(ws);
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
        startAt: null
      };

      this.rooms.set(code, room);
      this.joinRoom(ws, room, msg.name);
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '').toUpperCase();
      const room = this.rooms.get(code);

      if (!room) {
        return this.send(ws, { type: 'error', message: 'Room not found' });
      }

      if (room.started) {
        return this.send(ws, { type: 'error', message: 'Match already started' });
      }

      this.joinRoom(ws, room, msg.name);
    }
  }
}
