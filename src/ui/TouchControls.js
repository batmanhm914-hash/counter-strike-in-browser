export function isTouchDevice() {
  return navigator.maxTouchPoints > 0 &&
    window.matchMedia('(pointer: coarse)').matches;
}

export function createTouchControls(input) {
  const style = document.createElement('style');
  style.textContent = `
    #touch-controls {
      position: fixed;
      inset: 0;
      z-index: 20;
      pointer-events: none;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
    }
    #touch-look {
      position: absolute;
      left: 42%;
      right: 0;
      top: 0;
      bottom: 0;
      pointer-events: auto;
      touch-action: none;
    }
    .tc-btn {
      position: absolute;
      width: 58px;
      height: 58px;
      border: 1px solid #ffffff88;
      border-radius: 15px;
      background: #111b;
      color: white;
      font-size: 19px;
      font-weight: bold;
      pointer-events: auto;
      touch-action: none;
    }
    .tc-btn:active { background: #667788cc; }
    #tc-w { left: 105px; bottom: 145px; }
    #tc-a { left: 38px; bottom: 78px; }
    #tc-s { left: 105px; bottom: 78px; }
    #tc-d { left: 172px; bottom: 78px; }
    #tc-fire {
      right: 25px; bottom: 105px;
      width: 82px; height: 82px;
      border-radius: 50%; background: #a22d;
    }
    #tc-jump { right: 120px; bottom: 35px; }
    #tc-reload { right: 120px; bottom: 105px; }
    #tc-crouch { right: 25px; bottom: 25px; }
    #tc-aim { right: 215px; bottom: 35px; }
    #tc-weapon { right: 215px; bottom: 110px; }
    @media (orientation: portrait) {
      #tc-w { left: 75px; bottom: 165px; }
      #tc-a { left: 12px; bottom: 98px; }
      #tc-s { left: 75px; bottom: 98px; }
      #tc-d { left: 138px; bottom: 98px; }
      #tc-fire { right: 15px; bottom: 125px; }
      #tc-jump { right: 90px; bottom: 45px; }
      #tc-reload { right: 90px; bottom: 115px; }
      #tc-crouch { right: 15px; bottom: 35px; }
      #tc-aim { right: 165px; bottom: 45px; }
      #tc-weapon { right: 165px; bottom: 115px; }
    }
  `;
  document.head.appendChild(style);

  const root = document.createElement('div');
  root.id = 'touch-controls';
  root.innerHTML = `
    <div id="touch-look"></div>
    <button class="tc-btn" id="tc-w">▲</button>
    <button class="tc-btn" id="tc-a">◀</button>
    <button class="tc-btn" id="tc-s">▼</button>
    <button class="tc-btn" id="tc-d">▶</button>
    <button class="tc-btn" id="tc-fire">FIRE</button>
    <button class="tc-btn" id="tc-jump">JUMP</button>
    <button class="tc-btn" id="tc-reload">R</button>
    <button class="tc-btn" id="tc-crouch">C</button>
    <button class="tc-btn" id="tc-aim">AIM</button>
    <button class="tc-btn" id="tc-weapon">WEAPON</button>
  `;
  document.body.appendChild(root);

  // Apply saved touch layout
  try {
    const saved = JSON.parse(localStorage.getItem('cs2.touch.layout') || '{}');
    root.querySelectorAll('.tc-btn').forEach(button => {
      const pos = saved[button.id];
      if (!pos) return;
      button.style.left = pos.x + '%';
      button.style.top = pos.y + '%';
      button.style.right = 'auto';
      button.style.bottom = 'auto';
    });
  } catch {}


  const keyButtons = {
    'tc-w': 'forward',
    'tc-a': 'left',
    'tc-s': 'back',
    'tc-d': 'right',
    'tc-jump': 'jump',
    'tc-crouch': 'crouch',
  };

  function holdKey(button, code) {
    const el = root.querySelector('#' + button);
    const ids = new Set();

    el.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      ids.add(e.pointerId);
      input.keys.add(code);
      input.pressed.add(code);
      el.setPointerCapture(e.pointerId);
    });
    const release = e => {
      ids.delete(e.pointerId);
      if (!ids.size) input.keys.delete(code);
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  for (const [id, action] of Object.entries(keyButtons)) {
    const code = (input.constructor.BINDS[action] || [])[0];
    if (code) holdKey(id, code);
  }

  function mouseButton(id, button) {
    const el = root.querySelector('#' + id);
    const ids = new Set();
    el.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      ids.add(e.pointerId);
      input.mouseDown.add(button);
      input.mousePressed.add(button);
      el.setPointerCapture(e.pointerId);
    });
    const release = e => {
      ids.delete(e.pointerId);
      if (!ids.size) input.mouseDown.delete(button);
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  mouseButton('tc-fire', 0);
  mouseButton('tc-aim', 2);

  function pressKey(id, code) {
    const el = root.querySelector('#' + id);
    el.addEventListener('pointerdown', e => {
      e.preventDefault();
      e.stopPropagation();
      input.pressed.add(code);
      input.keys.add(code);
      setTimeout(() => input.keys.delete(code), 80);
    });
  }

  pressKey('tc-reload', input.constructor.BINDS.reload[0]);

  root.querySelector('#tc-weapon').addEventListener('pointerdown', e => {
    e.preventDefault();
    e.stopPropagation();
    const current = Number(input._touchWeapon || 1);
    const next = current >= 3 ? 1 : current + 1;
    input._touchWeapon = next;
    const code = input.constructor.BINDS['weapon' + next][0];
    input.pressed.add(code);
    input.keys.add(code);
    setTimeout(() => input.keys.delete(code), 80);
  });

  const look = root.querySelector('#touch-look');
  let last = null;
  look.addEventListener('pointerdown', e => {
    last = { id: e.pointerId, x: e.clientX, y: e.clientY };
    look.setPointerCapture(e.pointerId);
  });
  look.addEventListener('pointermove', e => {
    if (!last || last.id !== e.pointerId) return;
    input.mouseDX += (e.clientX - last.x) * 3;
    input.mouseDY += (e.clientY - last.y) * 3;
    last.x = e.clientX;
    last.y = e.clientY;
  });
  const stopLook = e => {
    if (last && last.id === e.pointerId) last = null;
  };
  look.addEventListener('pointerup', stopLook);
  look.addEventListener('pointercancel', stopLook);

  return root;
}
