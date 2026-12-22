class MultiplayerClient {
  constructor() {
    this.socket = null;
    this.handlers = new Map();
    this.playerId = null;
    this.roomCode = null;
    this.team = null;
    this.hostId = null;
    this.started = false;
    this.startAt = null;
    this.keepAlive = null;
  }

  connect(type, code = '', name = 'Player') {
    this.disconnect();

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(`${protocol}//${location.host}/ws`);

    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) return;

      socket.send(JSON.stringify({
        type,
        code,
        name: String(name).slice(0, 16)
      }));

      // keep-alive: an idle lobby socket is silently dropped by phone networks / proxies, which used to destroy the room
      clearInterval(this.keepAlive);
      this.keepAlive = setInterval(() => {
        if (this.socket === socket && socket.readyState === WebSocket.OPEN) socket.send('{"type":"ping"}');
      }, 20000);

      this.emit('connected');
    };

    socket.onmessage = event => {
      if (this.socket !== socket) return;

      try {
        const message = JSON.parse(event.data);
        this.emit(message.type, message);
      } catch {
        this.emit('error', { message: 'Invalid server response' });
      }
    };

    socket.onerror = () => {
      this.emit('error', { message: 'Connection failed' });
    };

    socket.onclose = () => {
      if (this.socket !== socket) return;
      clearInterval(this.keepAlive);

      this.socket = null;
      this.emit('disconnected');
    };

    return socket;
  }

  send(data) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;

    this.socket.send(JSON.stringify(data));
    return true;
  }

  on(type, callback) {
    if (!this.handlers.has(type)) {
      this.handlers.set(type, new Set());
    }

    this.handlers.get(type).add(callback);

    return () => this.handlers.get(type)?.delete(callback);
  }

  emit(type, data) {
    if (type === 'joined') {
      this.playerId = data.id;
      this.roomCode = data.code;
      this.team = data.team;
    }

    if (type === 'room_state') {
      this.hostId = data.hostId;
      this.started = !!data.started;
      // the roster is the truth about our own team too (never trust a stale copy)
      const me = data.players?.find(p => p.id === this.playerId);
      if (me?.team) this.team = me.team;
    }

    if (type === 'match_start') {
      this.started = true;
      this.startAt = data.startAt;
    }

    if (type === 'disconnected') {
      this.playerId = null;
      this.roomCode = null;
      this.team = null;
      this.hostId = null;
      this.started = false;
      this.startAt = null;
    }

    for (const callback of this.handlers.get(type) || []) {
      callback(data);
    }
  }

  disconnect() {
    const socket = this.socket;
    const hadConnection = !!socket || !!this.roomCode;

    this.socket = null;
    this.playerId = null;
    this.roomCode = null;
    this.team = null;
    clearInterval(this.keepAlive);

    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      socket.close();
    }

    if (hadConnection) this.emit('disconnected');
  }

  // PLAYER_STATE_SYNC_V1
  updatePlayerState({ hp, alive, weapon }) {
    return this.send({
      type: 'player_state',
      hp,
      alive,
      weapon
    });
  }

  hitPlayer(targetId, hit = {}) {
    return this.send({
      type: 'player_hit',
      targetId,
      weapon: hit.weapon,
      part: hit.part,
      melee: !!hit.melee,
      kind: hit.kind
    });
  }

  /** Bomb (server-authoritative): the carrier finished planting / a CT started, stopped or finished defusing. */
  plantBomb(pos, yaw) {
    return this.send({ type: 'bomb_plant', x: pos.x, y: pos.y, z: pos.z, yaw });
  }

  defuseBomb(state) {
    return this.send({ type: 'bomb_defuse', state });
  }

  setReady(ready) {
    return this.send({ type: 'ready', ready: !!ready });
  }

  startMatch() {
    return this.send({ type: 'start_match' });
  }

  get connected() {
    return this.socket?.readyState === WebSocket.OPEN;
  }
}

export const multiplayer = new MultiplayerClient();
