from pathlib import Path
from datetime import datetime
import shutil
import sys

root = Path(".")
files = [
    Path("src/net/RemotePlayers.js"),
    Path("src/gameplay/Combat.js"),
    Path("server.js"),
    Path("vite.config.js"),
]

for f in files:
    if not f.exists():
        sys.exit(f"ERROR: فایل پیدا نشد: {f}")

backup = Path("backup-phase1-" + datetime.now().strftime("%Y%m%d-%H%M%S"))
backup.mkdir()
for f in files:
    dest = backup / f
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(f, dest)

def replace_once(path, old, new, label):
    text = path.read_text()
    count = text.count(old)
    if count != 1:
        sys.exit(f"STOP: {label}: انتظار یک تطبیق بود، پیدا شد {count}. فایل‌ها را دستی تغییر ندادم.")
    path.write_text(text.replace(old, new, 1))
    print("OK:", label)

# 1) حذف ثبت دوباره رویداد مرگ
p = Path("src/net/RemotePlayers.js")
replace_once(
    p,
"""    this.onPlayerDied = multiplayer.on('player_died', msg => {
      this.killPlayer(msg.id);
    });

    this.onDisconnect = multiplayer.on('disconnected', () => {
      this.clear();
    });

    this.onPlayerDamaged = multiplayer.on('player_damaged', msg => {
      this.updatePlayerState(msg);
    });

    this.onPlayerDied = multiplayer.on('player_died', msg => {
      this.killPlayer(msg.id);
    });
""",
"""    this.onPlayerDied = multiplayer.on('player_died', msg => {
      this.killPlayer(msg.id);
    });

    this.onDisconnect = multiplayer.on('disconnected', () => {
      this.clear();
    });

    this.onPlayerDamaged = multiplayer.on('player_damaged', msg => {
      this.updatePlayerState(msg);
    });
""",
"حذف listener تکراری player_died"
)

# 2) جلوگیری از بازنویسی HP سرور با HP بالاتر از کلاینت
p = Path("server.js")
old = """  const wasAlive = player.alive;

  player.hp = hp;
  player.alive = alive;
  player.weapon = weapon;
"""
new = """  const wasAlive = player.alive;

  // SERVER_HP_GUARD_V1:
  // Client may report damage from local bots, but cannot heal or revive itself.
  player.hp = Math.min(player.hp ?? 100, hp);
  player.alive = wasAlive && alive && player.hp > 0;
  player.weapon = weapon;
"""
replace_once(p, old, new, "محافظت از HP مرجع سرور")

# 3) دریافت دمیج سرور برای بازیکن محلی
p = Path("src/gameplay/Combat.js")
old = """  constructor(game) {
    this.game = game;
    bus.on(Events.HIT, (e) => this.onHit(e));
  }
"""
new = """  constructor(game) {
    this.game = game;
    bus.on(Events.HIT, (e) => this.onHit(e));

    // LOCAL_NETWORK_DAMAGE_V1
    this.offNetworkDamage = multiplayer.on('player_damaged', msg => {
      if (msg.id !== multiplayer.playerId) return;

      const p = state.player;
      if (!Number.isFinite(msg.hp)) return;

      const previousHp = p.hp;
      p.hp = Math.max(0, Math.min(100, msg.hp));
      p.alive = msg.alive === true && p.hp > 0;

      if (p.hp < previousHp) {
        bus.emit(Events.PLAYER_DAMAGE, {
          amount: Number(msg.damage) || previousHp - p.hp,
          attacker: msg.attackerId || 'Enemy',
          attackerName: 'Enemy',
          weapon: msg.weapon || 'ak47',
          part: msg.part || 'chest',
          hp: p.hp
        });
      }

      if (!p.alive && previousHp > 0) {
        bus.emit(Events.PLAYER_DEATH, {
          attacker: msg.attackerId || 'Enemy',
          attackerName: 'Enemy',
          weapon: msg.weapon || 'ak47',
          headshot: msg.part === 'head'
        });
      }
    });
  }
"""
replace_once(p, old, new, "دریافت دمیج بازیکن محلی")

# 4) کش فایل‌های ثابت در preview
p = Path("vite.config.js")
old = """      if (path === '/' || path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (path.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (path.startsWith('/models/')) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }
"""
new = """      if (path === '/' || path.endsWith('.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (path.startsWith('/assets/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\\.(js|css|mjs)$/.test(path)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\\.(ogg|mp3|wav|mp4|webm|glb|gltf|bin|png|jpg|jpeg|webp|ktx2|basis|woff2?)$/i.test(path)) {
        res.setHeader('Cache-Control', 'public, max-age=604800');
      }
"""
replace_once(p, old, new, "کش فایل‌های ثابت و رسانه")

print("\\nPatch files updated. Backup:", backup)
