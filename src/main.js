import { Game } from './core/Game.js';
import { multiplayer } from './net/MultiplayerClient.js';
import { wavedash, wireWavedash } from './wavedash.js';
import { BRAND } from './brand.js';
import { isTouchDevice, createTouchControls } from './ui/TouchControls.js';

const canvas = document.getElementById('game');
const overlay = document.getElementById('overlay');
const startBtn = document.getElementById('start');
const loading = document.getElementById('loading');
const welcomeScreen = document.getElementById('welcome-screen');

const mainMenu = document.getElementById('main-menu');

startBtn.disabled = true;
const initialGraphics = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem('cs2.settings') || '{}');
    return ['AUTO', 'LOW', 'MEDIUM', 'HIGH'].includes(saved.graphics)
      ? saved.graphics : 'AUTO';
  } catch { return 'AUTO'; }
})();
const game = new Game(canvas, initialGraphics);
const mobileDevice = isTouchDevice();
window.__game = game; // debug / screenshot hooks
if (BRAND.title) {
  document.title = BRAND.title;
  startBtn.querySelector('.map').innerHTML = BRAND.mapLine;
}

wireWavedash();
wavedash.ready();
game.init((p) => { loading.textContent = `loading map… ${Math.round(p * 100)}%`; }).then(() => {
  loading.textContent = 'ready';
  try { initKeyBindings(); }
  catch (error) { console.error('Key Bindings error:', error); }
  startBtn.disabled = false;
}).catch((e) => { loading.style.whiteSpace = 'pre-wrap'; loading.style.fontSize = '11px'; loading.textContent = 'FAILED:\n' + (e.stack || e.message); console.error('GAME INIT ERROR:', e); });

/**
 * Raw mouse input: unadjustedMovement skips the OS pointer acceleration/ballistics (CS "raw input"). Chromium returns a
 * promise that rejects when the platform can't do it (then lock plainly); Firefox throws on the options argument.
 */
function lockPointer() {
  const plain = () => {
    const q = canvas.requestPointerLock();
    // e.g. Chromium's "too many pointer lock requests" right after an Esc: bring the overlay back instead of a dead screen
    if (q && typeof q.catch === 'function') q.catch((e) => { console.warn('pointer lock refused:', e?.message || e); overlay.classList.remove('hidden'); });
  };
  try {
    const p = canvas.requestPointerLock({ unadjustedMovement: true });
    if (p && typeof p.catch === 'function') p.catch(plain);
  } catch { plain(); }
}
/**
 * Play = fullscreen + pointer lock. Fullscreen matters beyond immersion: Ctrl is the walk key, and Chromium only lets the
 * page keep Ctrl+W / Ctrl+1..8 (close tab / switch tab) when it is fullscreen with `navigator.keyboard.lock()` — Input
 * issues that lock on `fullscreenchange`. Order: request fullscreen, then lock the pointer once it resolves (or at once if
 * it rejects — headless Playwright, iframes, browsers that refuse — the game must still start). Already fullscreen
 * (re-click after Esc released only the pointer, or after a round): just re-lock. Firefox has no keyboard lock; it gets
 * fullscreen + pointer lock + Input's preventDefault.
 *
 * Automation (`navigator.webdriver` — set by Playwright / CDP — or `?nolock=1`): NO fullscreen, pointer lock or keyboard
 * lock. Headless Chromium grants all three, and on Windows pointer lock hides/confines/re-centres the real OS cursor
 * (SetCursorPos / ClipCursor on the hidden window), so every headless test run yanked the user's mouse. Instead the overlay
 * hides and Input reports itself locked (`forceLocked`), so synthetic key / mouse events drive the game as before.
 */
const NO_LOCK = navigator.webdriver === true || new URLSearchParams(location.search).get('nolock') === '1';
function enterGame() {
  const onlineSide = multiplayer.roomCode && multiplayer.team
    ? multiplayer.team.toLowerCase() : null;

  if ((onlineSide === 't' || onlineSide === 'ct') &&
      !game._onlineMatchPrepared && game.round && game.bots) {
    game._onlineMatchPrepared = true;
    game.bots.enabled = false;
    game.round.pinnedSide = onlineSide;
    game.round.nextSide = onlineSide;
    game.round.start();
    game.round.spawnPlayer();
    game.bots.spawnTeam();
  }

  overlay.classList.add('hidden');
  if (mobileDevice) {
    game.input.forceLocked = true;
    if (!document.getElementById('touch-controls')) createTouchControls(game.input);
    return;
  }
  if (NO_LOCK) { game.input.forceLocked = true; return; }
  if (document.fullscreenElement) { lockPointer(); return; }
  let fs;
  try { fs = document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }); } catch { fs = null; }
  if (fs && typeof fs.then === 'function') fs.then(lockPointer, lockPointer);
  else lockPointer();
}
setTimeout(() => {
  welcomeScreen.classList.add('welcome-exit');
  setTimeout(() => {
    welcomeScreen.hidden = true;
    mainMenu.hidden = false;
    mainMenu.classList.add('menu-enter');
  }, 900);
}, 5000);

startBtn.addEventListener('click', enterGame);
// Esc drops fullscreen and the pointer lock together; the overlay comes back and a click re-enters both.
document.addEventListener('pointerlockchange', () => {
  if (game.input?.forceLocked) return;   // automation never holds a real lock; the overlay stays hidden
  if (document.pointerLockElement !== canvas) overlay.classList.remove('hidden');
});
// Firefox reports a refused lock only through this event (no promise); the delay skips Chromium's transient
// unadjustedMovement rejection, which the plain retry above resolves a few ms later.
document.addEventListener('pointerlockerror', () => {
  setTimeout(() => { if (document.pointerLockElement !== canvas) overlay.classList.remove('hidden'); }, 300);
});
// round over: after the result has been up for a moment, a click starts a fresh round
canvas.addEventListener('mousedown', () => { if (game.round?.canRestart) game.round.restart(); });

// Debug view helper for review screenshots: ?view=x,y,z,yaw,pitch  (or window.__view(...))
window.__view = (x, y, z, yaw = 0, pitch = 0) => { overlay.classList.add('hidden'); game.mode = 'fly'; game.fly?.setView(x, y, z, yaw, pitch); };
window.__play = () => { game.mode = 'play'; };
const q = new URLSearchParams(location.search).get('view');
if (q) { const [x, y, z, yaw, pitch] = q.split(',').map(Number); addEventListener('load', () => setTimeout(() => window.__view(x, y, z, yaw, pitch), 1500)); }

const fullscreenBtn = document.getElementById('fullscreen');

fullscreenBtn?.addEventListener('click', async (event) => {
  event.stopPropagation();

  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    }
  } catch (error) {
    console.warn('Fullscreen unavailable:', error);
  }
});


// Settings panel
const settingsBtn = document.getElementById('settings');
const settingsPanel = document.getElementById('settings-panel');
const settingsBack = document.getElementById('settings-back');
const pcSens = document.getElementById('pc-sens');
const mobileSens = document.getElementById('mobile-sens');
const mobileSize = document.getElementById('mobile-size');
const mobileOpacity = document.getElementById('mobile-opacity');
const graphicsQuality = document.getElementById('graphics-quality');

const savedSettings = (() => {
  try { return JSON.parse(localStorage.getItem('cs2.settings') || '{}'); }
  catch { return {}; }
})();

pcSens.value = savedSettings.pcSens ?? game.input?.cs2Sensitivity ?? 2;
mobileSens.value = savedSettings.mobileSens ?? 3;
mobileSize.value = savedSettings.mobileSize ?? 58;
mobileOpacity.value = savedSettings.mobileOpacity ?? 70;
graphicsQuality.value = savedSettings.graphics ?? 'AUTO';


function initKeyBindings() {
const bindingsBox = document.getElementById('key-bindings');
const resetBindings = document.getElementById('reset-key-bindings');
const InputClass = game.input.constructor;

const bindLabels = {
  forward: 'Move forward',
  back: 'Move backward',
  left: 'Move left',
  right: 'Move right',
  jump: 'Jump',
  crouch: 'Crouch',
  walk: 'Walk',
  weapon1: 'Weapon 1',
  weapon2: 'Weapon 2',
  weapon3: 'Weapon 3',
  lastWeapon: 'Last weapon',
  reload: 'Reload',
  interact: 'Plant / defuse'
};

function displayKey(code) {
  const names = {
    Space: 'SPACE',
    ShiftLeft: 'LEFT SHIFT',
    ShiftRight: 'RIGHT SHIFT',
    ControlLeft: 'LEFT CTRL',
    ControlRight: 'RIGHT CTRL'
  };
  return names[code] || code.replace('Key', '').replace('Digit', '');
}

function renderKeyBindings() {
  if (!bindingsBox) return;

  bindingsBox.innerHTML = '';

  for (const [action, label] of Object.entries(bindLabels)) {
    const row = document.createElement('div');
    row.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:12px;margin:9px 0;';

    const title = document.createElement('span');
    title.textContent = label;
    title.style.cssText = 'font-size:13px;color:#eee;';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = displayKey(InputClass.BINDS[action][0]);
    button.style.cssText =
      'min-width:110px;padding:9px;background:#263545;color:#e8bd70;border:1px solid #80663e;border-radius:6px;';

    button.addEventListener('click', () => {
      button.textContent = 'PRESS A KEY...';

      const capture = event => {
        event.preventDefault();
        event.stopImmediatePropagation();

        if (event.code === 'Escape') {
          window.removeEventListener('keydown', capture, true);
          renderKeyBindings();
          return;
        }

        const alreadyUsed = Object.entries(InputClass.BINDS)
          .some(([other, codes]) =>
            other !== action && codes[0] === event.code
          );

        if (alreadyUsed) {
          button.textContent = 'ALREADY USED';
          window.removeEventListener('keydown', capture, true);
          return;
        }

        InputClass.BINDS[action] = [event.code];
        InputClass.GAME_KEYS.add(event.code);

        try {
          localStorage.setItem(
            'cs2.keybinds',
            JSON.stringify(InputClass.BINDS)
          );
        } catch {}

        window.removeEventListener('keydown', capture, true);
        renderKeyBindings();
      };

      window.addEventListener('keydown', capture, true);
    });

    row.append(title, button);
    bindingsBox.appendChild(row);
  }
}

resetBindings?.addEventListener('click', () => {
  InputClass.BINDS = JSON.parse(
    JSON.stringify(InputClass.DEFAULT_BINDS)
  );

  try {
    localStorage.removeItem('cs2.keybinds');
  } catch {}

  renderKeyBindings();
});

renderKeyBindings();
}


function saveSettings() {
  const values = {
    pcSens: Number(pcSens.value),
    mobileSens: Number(mobileSens.value),
    mobileSize: Number(mobileSize.value),
    mobileOpacity: Number(mobileOpacity.value),
    graphics: graphicsQuality.value
  };
  try { localStorage.setItem('cs2.settings', JSON.stringify(values)); } catch {}
  if (game.input) game.input.setSensitivity(values.pcSens, true);
  game.setGraphicsQuality(values.graphics);
  document.documentElement.style.setProperty('--tc-size', values.mobileSize + 'px');
  document.documentElement.style.setProperty('--tc-opacity', values.mobileOpacity / 100);
  if (game.input) game.input._touchLookSensitivity = values.mobileSens;
}

[pcSens, mobileSens, mobileSize, mobileOpacity, graphicsQuality].forEach(el =>
  el.addEventListener('input', saveSettings)
);

settingsBtn?.addEventListener('click', () => {
  settingsPanel.hidden = false;
  document.getElementById('main-menu').style.display = 'none';
});

settingsBack?.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  settingsPanel.hidden = true;
  settingsPanel.style.display = 'none';
  document.getElementById('main-menu').style.display = 'flex';
});

settingsBtn?.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  settingsPanel.hidden = false;
  settingsPanel.style.display = 'block';
  document.getElementById('main-menu').style.display = 'none';
});


// Touch layout editor inside Settings
const layoutPreview = document.getElementById('touch-layout-preview');
const resetLayout = document.getElementById('reset-touch-layout');
const layoutKey = 'cs2.touch.layout';

if (layoutPreview && !layoutPreview.dataset.ready) {
  layoutPreview.dataset.ready = '1';

  const defaults = {
    'tc-w': [22, 38], 'tc-a': [4, 65], 'tc-s': [22, 65],
    'tc-d': [40, 65], 'tc-fire': [76, 48], 'tc-jump': [65, 76],
    'tc-reload': [65, 48], 'tc-crouch': [84, 76],
    'tc-aim': [48, 76], 'tc-weapon': [48, 48]
  };

  function loadPreview() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(layoutKey) || '{}'); } catch {}

    layoutPreview.querySelectorAll('[data-control]').forEach(button => {
      const id = button.dataset.control;
      const pos = saved[id] || { x: defaults[id][0], y: defaults[id][1] };
      button.style.left = pos.x + '%';
      button.style.top = pos.y + '%';
    });
  }

  layoutPreview.querySelectorAll('[data-control]').forEach(button => {
    let drag = null;

    button.addEventListener('pointerdown', event => {
      event.preventDefault();
      drag = {
        id: event.pointerId,
        x: event.clientX - button.getBoundingClientRect().left,
        y: event.clientY - button.getBoundingClientRect().top
      };
      button.setPointerCapture(event.pointerId);
    });

    button.addEventListener('pointermove', event => {
      if (!drag || drag.id !== event.pointerId) return;

      const box = layoutPreview.getBoundingClientRect();
      const x = Math.max(0, Math.min(box.width - button.offsetWidth,
        event.clientX - box.left - drag.x));
      const y = Math.max(0, Math.min(box.height - button.offsetHeight,
        event.clientY - box.top - drag.y));

      button.style.left = (x / box.width * 100) + '%';
      button.style.top = (y / box.height * 100) + '%';
    });

    const finish = event => {
      if (!drag || drag.id !== event.pointerId) return;
      drag = null;

      const saved = {};
      layoutPreview.querySelectorAll('[data-control]').forEach(el => {
        saved[el.dataset.control] = {
          x: parseFloat(el.style.left),
          y: parseFloat(el.style.top)
        };
      });

      try { localStorage.setItem(layoutKey, JSON.stringify(saved)); } catch {}
    };

    button.addEventListener('pointerup', finish);
    button.addEventListener('pointercancel', finish);
  });

  resetLayout?.addEventListener('click', () => {
    localStorage.removeItem(layoutKey);
    loadPreview();
  });

  loadPreview();
}

saveSettings();
