import { createServer } from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes } from 'node:crypto';

const PORT = 3000;
const rooms = new Map();
const clients = new Map();

const http = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'online', rooms: rooms.size }));
});

const wss = new WebSocketServer({ server: http, maxPayload: 4096 });

function send(ws, data) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function broadcast(room) {
  const players = [...room.players.values()].map(p => ({
    id: p.id,
    name: p.name,
    team: p.team,
    ready: p.ready,
    // ROOM_STATE_HP_V1
    hp: p.hp ?? 100,
    alive: p.alive ?? true,
    weapon: p.weapon ?? 'ak47',
    position: p.position
  }));

  for (const p of room.players.values()) {
    send(p.ws, {
      type: 'room_state',
      code: room.code,
      hostId: room.hostId,
      started: room.started,
      players
    });
  }
}

function assignTeam(room) {
  const players = [...room.players.values()];
  const t = players.filter(p => p.team === 'T').length;
  const ct = players.filter(p => p.team === 'CT').length;

  if (t >= 6 && ct >= 6) return null;
  if (t >= 6) return 'CT';
  if (ct >= 6) return 'T';

  return t <= ct ? 'T' : 'CT';
}

function removePlayer(ws) {
  const info = clients.get(ws);
  if (!info) return;

  clients.delete(ws);

  const room = rooms.get(info.code);
  if (!room) return;

  room.players.delete(info.id);

  if (room.players.size > 0 && room.hostId === info.id) {
    room.hostId = room.players.keys().next().value;
    room.started = false;
    for (const p of room.players.values()) p.ready = false;
  }

  if (room.players.size === 0) {
    rooms.delete(room.code);
  } else {
    broadcast(room);
  }
}

function joinRoom(ws, room, name) {
  if (room.players.size >= 12) {
    return send(ws, { type: 'error', message: 'Room is full' });
  }

  const team = assignTeam(room);

  if (!team) {
    return send(ws, { type: 'error', message: 'Teams are full' });
  }

  const id = randomBytes(8).toString('hex');

  const player = {
    id,
    name: String(name || 'Player').trim().slice(0, 16) || 'Player',
    team,
    ws,
    position: null,
    ready: false,
    lastMoveAt: 0,
    hp: 100,
    alive: true,
    weapon: 'ak47'
  };

  room.players.set(id, player);
  if (!room.hostId) room.hostId = id;
  clients.set(ws, { code: room.code, id });

  send(ws, { type: 'joined', id, code: room.code, team });
  broadcast(room);
}

function handlePosition(ws, msg) {
  const info = clients.get(ws);
  if (!info) return;

  const room = rooms.get(info.code);
  const player = room?.players.get(info.id);
  if (!player) return;

  const now = Date.now();

  // Limit updates to at most 20 per second.
  if (now - player.lastMoveAt < 50) return;

  const { x, y, z, yaw, pitch } = msg;

  if (![x, y, z, yaw, pitch].every(Number.isFinite)) return;

  // Reject impossible or malformed coordinates.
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
      send(other.ws, {
        type: 'player_moved',
        id: player.id,
        position: player.position
      });
    }
  }
}

// PLAYER_STATE_SYNC_V1
function handlePlayerState(ws, msg) {
  const info = clients.get(ws);
  const room = info && rooms.get(info.code);
  const player = room?.players.get(info.id);
  if (!player || !room.started) return;

  const hp = Number(msg.hp);
  const alive = msg.alive;
  const weapon = String(msg.weapon || '');

  if (!Number.isFinite(hp) || hp < 0 || hp > 100) return;
  if (typeof alive !== 'boolean') return;
  if (!/^[a-zA-Z0-9_-]{1,24}$/.test(weapon)) return;

  const wasAlive = player.alive;

  // SERVER_HP_GUARD_V1:
  // Client may report damage from local bots, but cannot heal or revive itself.
  player.hp = Math.min(player.hp ?? 100, hp);
  player.alive = wasAlive && alive && player.hp > 0;
  player.weapon = weapon;

  // DEATH_SYNC_V1
  if (wasAlive && !alive) {
    for (const other of room.players.values()) {
      if (other.id !== player.id) {
        send(other.ws, {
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
      send(other.ws, {
        type: 'player_state_update',
        id: player.id,
        hp: player.hp,
        alive: player.alive,
        weapon: player.weapon
      });
    }
  }
}


// SERVER_HIT_VALIDATION_V1
const HIT_DAMAGE = {
  ak47: { head: 144, chest: 36, stomach: 45, arm: 36, leg: 27 },
  awp:  { head: 460, chest: 115, stomach: 144, arm: 115, leg: 86 }
};

function handlePlayerHit(ws, msg) {
  const info = clients.get(ws);
  if (!info) return;

  const room = rooms.get(info.code);
  const attacker = room?.players.get(info.id);
  const target = room?.players.get(String(msg.targetId || ''));

  if (!room?.started || !attacker || !target) return;
  if (attacker.id === target.id || attacker.team === target.team) return;
  if (attacker.alive === false || target.alive === false) return;

  const now = Date.now();
  if (now - (attacker.lastHitAt || 0) < 80) return;

  const weapon = String(msg.weapon || '');
  const part = String(msg.part || 'chest');
  const melee = msg.melee === true;

  let damage;

  if (melee) {
    if (weapon !== 'knife') return;
    const kind = msg.kind === 'secondary' ? 'secondary' : 'primary';
    damage = kind === 'secondary' ? 65 : 40;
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

  for (const player of room.players.values()) {
    send(player.ws, update);
  }

  if (!target.alive) {
    for (const player of room.players.values()) {
      send(player.ws, {
        type: 'player_died',
        id: target.id,
        attackerId: attacker.id,
        weapon
      });
    }
  }
}

function handleReady(ws, ready) {
  const info = clients.get(ws);
  const room = info && rooms.get(info.code);
  const player = room?.players.get(info.id);
  if (!player || room.started || player.id === room.hostId) return;

  player.ready = !!ready;
  broadcast(room);
}

function handleStart(ws) {
  const info = clients.get(ws);
  const room = info && rooms.get(info.code);
  if (!room || info.id !== room.hostId || room.started) return;

  const others = [...room.players.values()].filter(p => p.id !== room.hostId);
  if (others.length === 0 || !others.every(p => p.ready)) {
    return send(ws, { type: 'error', message: 'Waiting for all players to be ready.' });
  }

  room.started = true;
  room.startAt = Date.now() + 3000;
  broadcast(room);

  for (const p of room.players.values()) {
    send(p.ws, { type: 'match_start', startAt: room.startAt });
  }
}


// ROUND_CLOCK_SYNC_V1
function handleRoundBegin(ws) {
  const info = clients.get(ws);
  if (!info) return;
  const room = rooms.get(info.code);
  if (!room || !room.started || room.hostId !== info.id) return;

  const now = Date.now();
  room.roundNumber = (room.roundNumber || 0) + 1;
  room.roundStartAt = now;
  room.freezeUntil = now + 3000;
  room.roundEndsAt = now + 3000 + 115000;

  for (const p of room.players.values()) {
    p.hp = 100;
    p.alive = true;
  }

  broadcast(room, {
    type: 'round_sync',
    roundNumber: room.roundNumber,
    serverTime: now,
    roundStartAt: room.roundStartAt,
    freezeUntil: room.freezeUntil,
    roundEndsAt: room.roundEndsAt
  });

  for (const p of room.players.values()) {
    if (p.ws) send(p.ws, {
      type: 'player_state_update',
      id: p.id,
      hp: 100,
      alive: true,
      weapon: p.weapon || 'ak47'
    });
  }
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let msg;

    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return send(ws, { type: 'error', message: 'Invalid message' });
    }

    if (clients.has(ws)) {
      if (msg.type === 'begin_round') handleRoundBegin(ws);
      else if (msg.type === 'position') handlePosition(ws, msg);
      else if (msg.type === 'player_hit') handlePlayerHit(ws, msg);
      else if (msg.type === 'player_state') handlePlayerState(ws, msg);
      else if (msg.type === 'ready') handleReady(ws, msg.ready);
      else if (msg.type === 'start_match') handleStart(ws);
      return;
    }

    if (msg.type === 'create') {
      let code;

      do {
        code = randomBytes(3).toString('hex').toUpperCase();
      } while (rooms.has(code));

      const room = { code, players: new Map(), hostId: null, started: false, startAt: null };
      rooms.set(code, room);
      joinRoom(ws, room, msg.name);
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '').toUpperCase();
      const room = rooms.get(code);

      if (!room) {
        return send(ws, { type: 'error', message: 'Room not found' });
      }
      if (room.started) {
        return send(ws, { type: 'error', message: 'Match already started' });
      }

      joinRoom(ws, room, msg.name);
    }
  });

  ws.on('close', () => removePlayer(ws));
  ws.on('error', () => removePlayer(ws));
});


// MULTIPLAYER_HEARTBEAT_V1
// Detect broken connections and remove inactive clients.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      removePlayer(ws);
      ws.terminate();
      continue;
    }

    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });
});

wss.on('close', () => clearInterval(heartbeat));

http.listen(PORT, '0.0.0.0', () => {
  console.log(`Multiplayer server running on port ${PORT}`);
});
