from pathlib import Path
from datetime import datetime
import shutil
import sys

files = {
    "round": Path("src/gameplay/Round.js"),
    "remote": Path("src/net/RemotePlayers.js"),
}

for name, path in files.items():
    if not path.exists():
        sys.exit(f"ERROR: {path} پیدا نشد")

r = files["round"].read_text()
p = files["remote"].read_text()

if "ROUND_RESTART_AUTHORITY_V1" in r or "REMOTE_DEATH_ANIMATION_FIX_V1" in p:
    sys.exit("این پچ قبلاً نصب شده است؛ تغییری انجام نشد.")

# Exact pattern checks
checks = [
    ("round constructor", "this.networkRound = null;"),
    ("round sync listener", "multiplayer.on('round_sync', (msg) => {"),
    ("round restart", "  restart() {"),
    ("round over timer", "if (this.endT >= END_HOLD && !this.noAutoRestart) this.restart();"),
    ("remote state", "  updatePlayerState(msg) {"),
    ("remote death", "  killPlayer(id) {"),
    ("remote death guard", "if (!remote || remote.alive === false) return;"),
]

for name, marker in checks:
    source = r if name.startswith("round") else p
    if marker not in source:
        sys.exit(f"STOP: الگوی {name} پیدا نشد؛ هیچ فایلی تغییر نکرد.")

backup = Path("backup-phase3-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
backup.mkdir()
for name, path in files.items():
    shutil.copy2(path, backup / path.name)

# 1) Round synchronization: only host advances; others wait for server.
r = r.replace(
    "    this.networkRound = null;\n    this.networkClockOffset = 0;",
    """    this.networkRound = null;
    this.networkClockOffset = 0;
    this.networkRoundNumber = 0;
    this._applyingNetworkRound = false;
    // ROUND_RESTART_AUTHORITY_V1"""
, 1)

old_listener = """    multiplayer.on('round_sync', (msg) => {
      const receivedAt = Date.now();
      this.networkClockOffset = Number(msg.serverTime) - receivedAt;
      this.networkRound = msg;
      state.roundTime = Math.max(0, (Number(msg.roundEndsAt) - (receivedAt + this.networkClockOffset)) / 1000);
      state.freezeTime = Math.max(0, (Number(msg.freezeUntil) - (receivedAt + this.networkClockOffset)) / 1000);
      state.phase = state.freezeTime > 0 ? 'freeze' : 'live';
    });"""

new_listener = """    multiplayer.on('round_sync', (msg) => {
      const receivedAt = Date.now();
      const incomingRound = Number(msg.roundNumber) || 0;
      const isNewRound = incomingRound > this.networkRoundNumber;

      this.networkClockOffset = Number(msg.serverTime) - receivedAt;
      this.networkRound = msg;

      // The host has already restarted locally. Other clients restart only
      // after receiving the server's official round_sync.
      if (isNewRound && this.networkRoundNumber > 0 &&
          multiplayer.playerId !== multiplayer.hostId) {
        this._applyingNetworkRound = true;
        try {
          this.restart();
        } finally {
          this._applyingNetworkRound = false;
        }
      }

      this.networkRoundNumber = Math.max(this.networkRoundNumber, incomingRound);

      state.roundTime = Math.max(0, (Number(msg.roundEndsAt) -
        (receivedAt + this.networkClockOffset)) / 1000);
      state.freezeTime = Math.max(0, (Number(msg.freezeUntil) -
        (receivedAt + this.networkClockOffset)) / 1000);
      state.phase = state.freezeTime > 0 ? 'freeze' : 'live';
    });"""

r = r.replace(old_listener, new_listener, 1)

old_restart = """  restart() {
    const g = this.game;
    state.round++; this.lastAttacker = null;"""
new_restart = """  restart() {
    // ROUND_RESTART_AUTHORITY_V1
    if (multiplayer.connected &&
        multiplayer.playerId !== multiplayer.hostId &&
        !this._applyingNetworkRound) return;

    const g = this.game;
    state.round++; this.lastAttacker = null;"""
r = r.replace(old_restart, new_restart, 1)

old_timer = """      if (this.endT >= END_HOLD && !this.noAutoRestart) this.restart();   // mp_round_restart_delay"""
new_timer = """      if (this.endT >= END_HOLD && !this.noAutoRestart) {
        if (!multiplayer.connected ||
            multiplayer.playerId === multiplayer.hostId) {
          this.restart();
        }
        // Non-host clients wait for the host's round_sync.
      }"""
r = r.replace(old_timer, new_timer, 1)

# 2) Fix death animation: player_damaged may set alive=false before player_died arrives.
old_state = """    if (remote) {
      remote.hp = msg.hp;
      remote.alive = msg.alive;
      remote.weapon = msg.weapon;
    }"""
new_state = """    if (remote) {
      remote.hp = msg.hp;
      remote.alive = msg.alive;
      remote.weapon = msg.weapon;

      // REMOTE_DEATH_ANIMATION_FIX_V1
      if (msg.alive === true) {
        remote.deathPlayed = false;
        if (remote.death) remote.death.stop();
      }
    }"""
p = p.replace(old_state, new_state, 1)

old_death = """    if (!remote || remote.alive === false) return;

    remote.alive = false;
    remote.hp = 0;
    remote.moving = false;"""
new_death = """    // REMOTE_DEATH_ANIMATION_FIX_V1
    if (!remote || remote.deathPlayed) return;

    remote.deathPlayed = true;
    remote.alive = false;
    remote.hp = 0;
    remote.moving = false;"""
p = p.replace(old_death, new_death, 1)

# Write only after all transformations have succeeded.
files["round"].write_text(r)
files["remote"].write_text(p)

print("OK: فقط میزبان شروع راند بعدی را کنترل می‌کند.")
print("OK: سایر بازیکنان با round_sync وارد راند جدید می‌شوند.")
print("OK: انیمیشن مرگ حتی پس از دریافت player_damaged اجرا می‌شود.")
print("Backup:", backup)

