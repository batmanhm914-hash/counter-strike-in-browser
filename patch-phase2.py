from pathlib import Path
from datetime import datetime
import shutil
import sys

ROOT = Path(".")
server_path = ROOT / "server.js"
round_path = ROOT / "src/gameplay/Round.js"

for p in (server_path, round_path):
    if not p.exists():
        sys.exit(f"ERROR: فایل پیدا نشد: {p}")

server = server_path.read_text()
roundjs = round_path.read_text()

if "ROUND_CLOCK_SYNC_V1" in server or "ROUND_CLOCK_SYNC_V1" in roundjs:
    sys.exit("این پچ قبلاً نصب شده یا بخشی از آن وجود دارد؛ تغییری انجام نشد.")

checks = [
    ("server dispatch", "if (clients.has(ws)) {"),
    ("server start handler", "function handleStart"),
    ("round import", "import { BRAND } from '../brand.js';"),
    ("round start", "  start() {\n    resetRound();"),
    ("round update", "  update(dt) {"),
]

for name, marker in checks:
    source = server if name.startswith("server") else roundjs
    if marker not in source:
        sys.exit(f"STOP: الگوی لازم پیدا نشد: {name}")

stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
backup = ROOT / f"backup-phase2-{stamp}"
backup.mkdir()
shutil.copy2(server_path, backup / "server.js")
shutil.copy2(round_path, backup / "Round.js")

# --- Server: round clock and server-side HP reset ---

if "function handleRoundBegin" not in server:
    anchor = "wss.on('connection', ws => {"
    handler = r"""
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

"""
    server = server.replace(anchor, handler + anchor, 1)

# Add dispatch for begin_round
old = "if (msg.type === 'position') handlePosition(ws, msg);"
if old not in server:
    sys.exit("STOP: dispatch position پیدا نشد.")
server = server.replace(
    old,
    "if (msg.type === 'begin_round') handleRoundBegin(ws);\n      else " + old,
    1
)

# --- Client Round: receive authoritative round clock ---

roundjs = roundjs.replace(
    "import { BRAND } from '../brand.js';",
    "import { BRAND } from '../brand.js';\nimport { multiplayer } from '../net/MultiplayerClient.js';",
    1
)

# Add network clock fields and listener
anchor = "    this.endT = 0;"
insert = """    this.endT = 0;
    // ROUND_CLOCK_SYNC_V1
    this.networkRound = null;
    this.networkClockOffset = 0;
    multiplayer.on('round_sync', (msg) => {
      const receivedAt = Date.now();
      this.networkClockOffset = Number(msg.serverTime) - receivedAt;
      this.networkRound = msg;
      state.roundTime = Math.max(0, (Number(msg.roundEndsAt) - (receivedAt + this.networkClockOffset)) / 1000);
      state.freezeTime = Math.max(0, (Number(msg.freezeUntil) - (receivedAt + this.networkClockOffset)) / 1000);
      state.phase = state.freezeTime > 0 ? 'freeze' : 'live';
    });
"""
roundjs = roundjs.replace(anchor, insert, 1)

# On start, host announces the round. Other clients are aligned by round_sync.
old = """    this.endT = 0;
    bus.emit(Events.ROUND_START, {});"""
new = """    this.endT = 0;
    if (multiplayer.connected &&
        multiplayer.playerId &&
        multiplayer.hostId === multiplayer.playerId) {
      multiplayer.send({ type: 'begin_round' });
    }
    bus.emit(Events.ROUND_START, {});"""
if old not in roundjs:
    sys.exit("STOP: انتهای Round.start پیدا نشد.")
roundjs = roundjs.replace(old, new, 1)

# Use server clock for online round countdown
old = """    if (state.phase === 'freeze') {
      // the freeze clock only runs once the player is in (pointer locked) so the round doesn't start on the menu
      if (g.input.locked || this.go) state.freezeTime -= dt;
      if (state.freezeTime <= 0) { state.phase = 'live'; bus.emit(Events.SOUND, { id: 'round_live' }); }
      return;
    }"""
new = """    if (state.phase === 'freeze') {
      if (multiplayer.connected && this.networkRound) {
        const now = Date.now() + this.networkClockOffset;
        state.freezeTime = Math.max(0, (Number(this.networkRound.freezeUntil) - now) / 1000);
        state.roundTime = Math.max(0, (Number(this.networkRound.roundEndsAt) - now) / 1000);
      } else {
        // the freeze clock only runs once the player is in (pointer locked) so the round doesn't start on the menu
        if (g.input.locked || this.go) state.freezeTime -= dt;
      }
      if (state.freezeTime <= 0) { state.phase = 'live'; bus.emit(Events.SOUND, { id: 'round_live' }); }
      return;
    }"""
if old not in roundjs:
    sys.exit("STOP: freeze update پیدا نشد.")
roundjs = roundjs.replace(old, new, 1)

old = """    if (state.phase === 'live') {
      state.roundTime = Math.max(0, state.roundTime - dt);
      if (state.roundTime <= 0) { this._end('CT', 'Time ran out'); return; }"""
new = """    if (state.phase === 'live') {
      if (multiplayer.connected && this.networkRound) {
        const now = Date.now() + this.networkClockOffset;
        state.roundTime = Math.max(0, (Number(this.networkRound.roundEndsAt) - now) / 1000);
      } else {
        state.roundTime = Math.max(0, state.roundTime - dt);
      }
      if (state.roundTime <= 0) { this._end('CT', 'Time ran out'); return; }"""
if old not in roundjs:
    sys.exit("STOP: live countdown پیدا نشد.")
roundjs = roundjs.replace(old, new, 1)

# Commit only after all transformations succeeded
server_path.write_text(server)
round_path.write_text(roundjs)

print("OK: ساعت راند از زمان سرور همگام می‌شود.")
print("OK: شروع راند توسط میزبان به سرور اعلام می‌شود.")
print("OK: HP بازیکنان در شروع راند سمت سرور به 100 برمی‌گردد.")
print(f"Backup: {backup}")

