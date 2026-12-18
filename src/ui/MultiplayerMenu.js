import { multiplayer } from '../net/MultiplayerClient.js';

const friends = document.getElementById('friends');

if (friends) {
  friends.disabled = false;
  friends.textContent = 'PLAY WITH FRIENDS';

  const panel = document.createElement('div');
  panel.id = 'multiplayer-panel';
  panel.innerHTML = `
    <h2>PLAY WITH FRIENDS</h2>
    <button id="mp-create">CREATE ROOM</button>
    <input id="mp-code" maxlength="6" placeholder="ROOM CODE">
    <button id="mp-join">JOIN ROOM</button>
    <p id="mp-status">Create a room or enter an invite code.</p>
    <h3 id="mp-room"></h3>
    <div id="mp-players"></div>
    <button id="mp-ready" style="display:none">READY</button>
    <button id="mp-start" style="display:none">START MATCH</button>
    <button id="mp-close">LEAVE ROOM</button>
  `;

  Object.assign(panel.style, {
    display: 'none',
    position: 'absolute',
    zIndex: '100',
    top: '50%',
    left: '50%',
    transform: 'translate(-50%,-50%)',
    width: 'min(88vw,360px)',
    maxHeight: '80vh',
    overflowY: 'auto',
    padding: '22px',
    background: '#101923',
    color: '#e8bd70',
    border: '1px solid #a88750',
    textAlign: 'center',
    boxSizing: 'border-box'
  });

  document.body.appendChild(panel);

  const style = document.createElement('style');
  style.textContent = `
    #multiplayer-panel button,
    #multiplayer-panel input {
      display: block;
      width: 100%;
      box-sizing: border-box;
      margin: 12px 0;
      padding: 13px;
      background: #202832;
      color: #e8bd70;
      border: 1px solid #80663e;
      font-weight: bold;
    }
    #multiplayer-panel input {
      background: white;
      color: #111;
    }
    #mp-status { color: white; font-size: 13px; }
    #mp-players { color: white; text-align: left; }
  `;
  document.head.appendChild(style);

  const status = document.getElementById('mp-status');
  const roomLabel = document.getElementById('mp-room');
  const playersBox = document.getElementById('mp-players');

  multiplayer.on('connected', () => {
    status.textContent = 'Connected. Joining room...';
  });

  multiplayer.on('joined', msg => {
    roomLabel.textContent = `ROOM: ${msg.code} | TEAM: ${msg.team}`;
    status.textContent = 'Successfully joined!';
    document.getElementById('mp-start').style.display = 'block';
  });

  multiplayer.on('room_state', msg => {
    if (msg.code === multiplayer.roomCode) {
      document.getElementById('mp-start').style.display = 'block';
    }

    playersBox.replaceChildren();

    const title = document.createElement('b');
    title.textContent = 'PLAYERS';
    playersBox.appendChild(title);

    for (const player of msg.players || []) {
      const row = document.createElement('div');
      const isHost = player.id === msg.hostId;
      row.textContent = `${player.name} — ${player.team} — ${isHost ? 'HOST' : (player.ready ? 'READY' : 'NOT READY')}`;
      playersBox.appendChild(row);
    }

    const isHost = multiplayer.playerId === msg.hostId;
    document.getElementById('mp-start').style.display = isHost && !msg.started ? 'block' : 'none';
    document.getElementById('mp-ready').style.display = !isHost && !msg.started ? 'block' : 'none';
  });

  multiplayer.on('error', msg => {
    status.textContent = msg.message || 'Connection error';
  });

  multiplayer.on('disconnected', () => {
    status.textContent = 'Disconnected from server.';
  });

  function connect(type, code = '') {
    playersBox.replaceChildren();
    roomLabel.textContent = '';
    status.textContent = 'Connecting...';

    const name = prompt('Enter your player name:') || 'Player';
    multiplayer.connect(type, code, name);
  }

  friends.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    panel.style.display = 'block';
  });

  document.getElementById('mp-ready').onclick = event => {
    const button = event.currentTarget;
    const ready = button.dataset.ready !== 'true';
    multiplayer.setReady(ready);
    button.dataset.ready = String(ready);
    button.textContent = ready ? 'CANCEL READY' : 'READY';
  };

  document.getElementById('mp-start').onclick = () => {
    multiplayer.startMatch();
  };

  multiplayer.on('match_start', () => {
    panel.style.display = 'none';
    document.getElementById('start')?.click();
  });

  document.getElementById('mp-create').onclick = () => {
    connect('create');
  };

  document.getElementById('mp-join').onclick = () => {
    const code = document.getElementById('mp-code').value.trim().toUpperCase();

    if (code.length !== 6) {
      status.textContent = 'Enter a valid 6-character room code.';
      return;
    }

    connect('join', code);
  };

  document.getElementById('mp-close').onclick = () => {
    panel.style.display = 'none';
    multiplayer.disconnect();

    roomLabel.textContent = '';
    playersBox.replaceChildren();
    status.textContent = 'Create a room or enter an invite code.';
  };
}
