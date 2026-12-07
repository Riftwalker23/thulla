/* Browser side: sign-in, lobby and table. The server decides everything about the game. */
(function () {
  'use strict';

  const T = window.Thulla;
  const $ = (id) => document.getElementById(id);

  // storage may be blocked (private window); the game still works for that visit
  const store = {
    get(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    set(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* not saved */ } },
    remove(key) { try { localStorage.removeItem(key); } catch (e) { /* nothing to remove */ } },
  };

  let token = store.get('thulla.token');
  let muted = store.get('thulla.muted') === '1';
  let room = null;
  let me = null;
  let stream = null;       // AbortController of the live connection
  let seen = null;         // {code, round, seq} of the last game event handled
  let shownOver = '';
  let invite = (new URLSearchParams(location.search).get('code') || '').toUpperCase().slice(0, 5);

  let iceServers = [];

  const voice = window.createVoice({
    send: (type, extra) => act(type, extra),
    notify: (text) => notify(text),
    iceServers: () => iceServers,
    onChange: () => {
      renderVoiceButtons();
      // Camera pictures sit next to the names, so redraw those.
      if (room && room.phase === 'lobby') renderLobby();
      else if (room && room.game) renderSeats();
    },
    onSpeaking: (peers) => {
      speaking = peers;
      markSpeaking();
    },
  });

  let speaking = new Set();  // peer ids of whoever is talking right now

  function markSpeaking() {
    for (const el of document.querySelectorAll('[data-peer]')) el.classList.toggle('speaking', speaking.has(el.dataset.peer));
  }

  /* A player's live camera if you can see it, otherwise their picture. */
  function face(i) {
    const seat = room.seats[i];
    const mine = i === room.you;
    if (!voice.active || !(mine ? voice.camera : seat.camera)) return avatar(seat);
    return voice.videoFor(mine ? 'me' : seat.peer);
  }

  // A video that was moved while redrawing may need a nudge to keep running.
  function resumeVideos() {
    for (const video of document.querySelectorAll('video')) if (video.srcObject && video.paused) video.play().catch(() => {});
  }

  function renderVoiceButtons() {
    $('voiceBtn').hidden = !room;
    $('voiceBtn').textContent = voice.active ? '📴 Leave call' : '🎧 Join call';
    $('micBtn').hidden = !room || !voice.active;
    $('micBtn').textContent = voice.muted ? '🙊 Unmute' : '🎤 Mute';
    $('camBtn').hidden = !room || !voice.active;
    $('camBtn').textContent = voice.camera ? '🚫 Camera off' : '📷 Camera on';
  }

  /* ---------- sound ---------- */

  let audioContext = null;
  const recording = new Audio('thulla.mp3');
  let hasRecording = false;
  recording.addEventListener('canplaythrough', () => { hasRecording = true; });

  // Browsers only allow sound after the person has touched the page.
  function unlockAudio() {
    if (!audioContext && window.AudioContext) audioContext = new AudioContext();
    if (audioContext && audioContext.state === 'suspended') audioContext.resume();
  }
  document.addEventListener('pointerdown', unlockAudio);
  document.addEventListener('keydown', unlockAudio);

  function thump() {
    if (!audioContext) return;
    const now = audioContext.currentTime;
    const osc = audioContext.createOscillator();
    const gain = audioContext.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(180, now);
    osc.frequency.exponentialRampToValueAtTime(45, now + 0.35);
    gain.gain.setValueAtTime(0.7, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);
    osc.connect(gain).connect(audioContext.destination);
    osc.start(now);
    osc.stop(now + 0.4);
  }

  /* Shouts "Thulla!": your own recording if thulla.mp3 exists, otherwise the browser's voice. */
  function thullaSound() {
    if (muted) return;
    if (hasRecording) {
      recording.currentTime = 0;
      recording.play().catch(() => thump());
      return;
    }
    thump();
    if (!window.speechSynthesis) return;
    const hindi = speechSynthesis.getVoices().find((v) => /^(hi|ur)/i.test(v.lang));
    const words = new SpeechSynthesisUtterance(hindi ? 'ठुल्ला!' : 'Thullaa!');
    if (hindi) words.voice = hindi;
    words.lang = hindi ? hindi.lang : 'en-US';
    words.rate = 0.85;
    words.volume = 1;
    speechSynthesis.cancel();
    speechSynthesis.speak(words);
  }

  function renderSoundButton() {
    $('soundBtn').textContent = muted ? '🔇' : '🔊';
    $('soundBtn').setAttribute('aria-label', muted ? 'Turn sound on' : 'Turn sound off');
  }

  /* ---------- talking to the server ---------- */

  function notify(text, sticky) {
    const el = $('notice');
    el.textContent = text;
    el.hidden = !text;
    clearTimeout(notify.timer);
    if (text && !sticky) notify.timer = setTimeout(() => { el.hidden = true; }, 4000);
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token) signOut();
    if (!res.ok) throw new Error(data.error || 'Could not reach the server.');
    return data;
  }

  async function act(type, extra) {
    try {
      await api('/api/action', { type, ...extra });
      return true;
    } catch (e) {
      notify(e.message);
      return false;
    }
  }

  /* One long request that delivers a line of JSON whenever something changes. */
  async function connect() {
    if (stream) stream.abort();
    const mine = (stream = new AbortController());
    try {
      const res = await fetch('/api/events', { headers: { Authorization: 'Bearer ' + token }, signal: mine.signal });
      if (res.status === 401) return signOut();
      if (!res.ok) throw new Error('offline');
      notify('');
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const lines = buffer.split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          const message = JSON.parse(line);
          if (message.type === 'state') update(message);
          if (message.type === 'signal') voice.onSignal(message.from, message.data);
        }
      }
    } catch (e) {
      if (mine.signal.aborted) return;
      console.warn('Connection lost:', e.message);
    }
    if (mine !== stream || !token) return;
    notify('Connection lost. Reconnecting…', true);
    setTimeout(() => { if (mine === stream && token) connect(); }, 2000);
  }

  /* ---------- sign in ---------- */

  async function onGoogleCredential(response) {
    try {
      const data = await api('/api/login', { credential: response.credential });
      token = data.token;
      store.set('thulla.token', token);
      connect();
    } catch (e) {
      notify(e.message);
    }
  }

  async function setupGoogle() {
    let clientId = '';
    try {
      const config = await (await fetch('/config')).json();
      clientId = config.googleClientId;
    } catch (e) {
      $('signinHelp').textContent = 'The game server is not running. Start it with: node server.js';
      return;
    }
    if (!clientId) {
      $('signinHelp').textContent = 'Google sign-in is not set up on this server yet. Add your Google Client ID (see README.md) and restart it.';
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = () => {
      google.accounts.id.initialize({ client_id: clientId, callback: onGoogleCredential });
      google.accounts.id.renderButton($('googleButton'), { theme: 'filled_black', size: 'large', shape: 'pill', text: 'signup_with' });
    };
    script.onerror = () => { $('signinHelp').textContent = 'Could not load Google sign-in. Check your internet connection.'; };
    document.head.append(script);
  }

  function signOut() {
    token = null;
    room = null;
    me = null;
    voice.stop();
    renderVoiceButtons();
    store.remove('thulla.token');
    if (stream) stream.abort();
    if (window.google && google.accounts) google.accounts.id.disableAutoSelect();
    notify('');
    show('signin');
  }

  /* ---------- screens ---------- */

  function show(screen) {
    for (const id of ['signin', 'home', 'lobby', 'game']) $(id).hidden = id !== screen;
    $('leaveBtn').hidden = screen !== 'game' && screen !== 'lobby';
    $('logoutBtn').hidden = screen !== 'home';
    if (screen !== 'game') {
      if ($('over').open) $('over').close();
    }
  }

  function avatar(seat) {
    const el = document.createElement(seat.picture ? 'img' : 'span');
    el.className = 'avatar';
    if (seat.picture) {
      el.src = seat.picture;
      el.alt = '';
      el.referrerPolicy = 'no-referrer';
    } else {
      el.textContent = seat.bot ? '🤖' : seat.name.slice(0, 1).toUpperCase();
    }
    return el;
  }

  function element(tag, text, className) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function renderHome() {
    const profile = $('profile');
    profile.textContent = '';
    const text = element('div', '');
    text.append(
      element('b', me.name),
      element('p', `${me.played} game${me.played === 1 ? '' : 's'} played, Bhabhi ${me.lost} time${me.lost === 1 ? '' : 's'}`, 'sub'),
    );
    profile.append(avatar(me), text);
    if (invite) $('codeInput').value = invite;
  }

  function renderLobby() {
    $('code').textContent = room.code;
    const list = $('players');
    list.textContent = '';
    room.seats.forEach((seat, i) => {
      const li = document.createElement('li');
      const tags = [i === room.you ? 'you' : '', seat.host ? 'host' : '', seat.away ? 'disconnected' : ''].filter(Boolean);
      if (seat.voice) tags.push(seat.camera ? '🎤📷' : '🎤');
      li.dataset.peer = seat.peer;
      li.append(face(i), element('span', seat.name + (tags.length ? ` (${tags.join(', ')})` : ''), 'grow'));
      if (room.host && i !== room.you) {
        const remove = element('button', 'Remove');
        remove.type = 'button';
        remove.addEventListener('click', () => act('removeSeat', { seat: i }));
        li.append(remove);
      }
      list.append(li);
    });
    const count = room.seats.length;
    const enough = count >= T.MIN_PLAYERS;
    $('hostControls').hidden = !room.host;
    $('botBtn').disabled = count >= T.MAX_PLAYERS;
    $('startBtn').disabled = !enough;
    // The deck choice appears once there are enough players for a game.
    $('deckRow').hidden = !enough;
    $('deckInput').value = String(room.decks);
    $('deckInput').disabled = !room.host;
    const joined = `${count} player${count === 1 ? '' : 's'} joined.`;
    $('lobbyHint').textContent = !enough
      ? `${joined} At least ${T.MIN_PLAYERS} are needed.`
      : room.host ? `${joined} When everyone is here, choose the decks and start.` : `${joined} Waiting for the host to start…`;
    markSpeaking();
    resumeVideos();
  }

  /* ---------- table ---------- */

  const isMe = (i) => i === room.you;
  const nameOf = (i) => room.seats[i].name;
  const who = (i) => (isMe(i) ? 'You' : nameOf(i));
  const verb = (i, mine, theirs) => (isMe(i) ? mine : theirs);

  /* Seat angle on the table: you at the bottom, play moves clockwise. */
  function spot(i, radiusX, radiusY) {
    const n = room.seats.length;
    const angle = Math.PI / 2 + (((i - room.you + n) % n) * 2 * Math.PI) / n;
    return { x: 50 + radiusX * Math.cos(angle), y: 50 + radiusY * Math.sin(angle), angle };
  }

  function cardElement(card, tag = 'div') {
    const el = document.createElement(tag);
    el.className = 'card' + (card.suit === 'H' || card.suit === 'D' ? ' red' : '');
    el.dataset.id = card.id;
    const rank = T.RANK_LABEL[card.rank] || card.rank;
    const symbol = T.SYMBOL[card.suit];
    el.innerHTML = `<span class="corner"><span>${rank}</span><span>${symbol}</span></span><span class="pip">${symbol}</span>`;
    el.setAttribute('aria-label', T.label(card));
    return el;
  }

  function plate(i) {
    const game = room.game;
    const el = element('div', '', 'plate');
    const title = element('b', '');
    el.dataset.peer = room.seats[i].peer;
    const marks = room.seats[i].voice ? (room.seats[i].camera ? ' 🎤📷' : ' 🎤') : '';
    title.append(face(i), element('span', nameOf(i), 'name'), marks);
    const place = game.safe.indexOf(i);
    const count = game.players[i].count;
    let info = `${count} card${count === 1 ? '' : 's'}`;
    if (place >= 0) info = `Safe #${place + 1}`;
    else if (game.loser === i) info = 'Bhabhi';
    else if (room.seats[i].away) info += ' · disconnected';
    el.append(title, element('small', info));
    return el;
  }

  function renderSeats() {
    const game = room.game;
    const seats = $('seats');
    seats.textContent = '';
    const crowded = room.seats.length > 8;
    $('game').classList.toggle('crowded', crowded);
    room.seats.forEach((_, i) => {
      if (isMe(i)) return;
      const pos = crowded ? spot(i, 43, 42) : spot(i, 40, 37);
      const seat = element('div', '', 'seat' + (game.turn === i ? ' turn' : '') + (game.players[i].out ? ' safe' : ''));
      seat.style.left = pos.x + '%';
      seat.style.top = pos.y + '%';
      const backs = element('div', '', 'backs');
      for (let k = 0; k < Math.min(game.players[i].count, 8); k++) backs.append(document.createElement('i'));
      seat.append(plate(i), backs);
      seats.append(seat);
    });

    const mine = $('me');
    mine.textContent = '';
    mine.className = (game.turn === room.you ? 'turn' : '') + (game.players[room.you].out ? ' safe' : '');
    mine.append(plate(room.you));
    $('waste').textContent = `Discarded: ${game.discarded}`;
    markSpeaking();
    resumeVideos();
  }

  function renderTrick() {
    const area = $('trick');
    const game = room.game;
    const wanted = new Set(game.trick.map((t) => t.card.id));
    for (const el of [...area.children]) if (!wanted.has(el.dataset.id)) el.remove();
    for (const { p, card } of game.trick) {
      let el = area.querySelector(`[data-id="${card.id}"]`);
      const pos = spot(p, 15, 20);
      if (!el) {
        el = cardElement(card);
        el.style.setProperty('--dx', Math.cos(pos.angle) * 140 + 'px');
        el.style.setProperty('--dy', Math.sin(pos.angle) * 140 + 'px');
        area.append(el);
      }
      el.style.left = pos.x + '%';
      el.style.top = pos.y + '%';
      el.classList.toggle('top', p === game.top);
      el.classList.toggle('thulla', Boolean(game.thulla) && game.thulla.by === p);
    }
  }

  function renderHand() {
    const hand = $('hand');
    const game = room.game;
    const legal = new Set(game.legal);
    hand.textContent = '';
    let previous = null;
    for (const card of game.hand) {
      const el = cardElement(card, 'button');
      el.type = 'button';
      if (previous && previous !== card.suit) el.classList.add('suit-start');
      previous = card.suit;
      if (legal.size) el.classList.add(legal.has(card.id) ? 'playable' : 'blocked');
      el.disabled = !legal.has(card.id);
      el.addEventListener('click', () => {
        for (const other of hand.children) other.disabled = true;   // no double taps
        act('play', { card: card.id }).then((ok) => { if (!ok && room && room.game) renderHand(); });
      });
      hand.append(el);
    }
  }

  function renderTakeButton() {
    const { request } = room.game;
    const asked = Boolean(request) && isMe(request.to);
    $('askBox').hidden = !asked;
    if (asked) $('askText').textContent = `${nameOf(request.from)} wants your cards. You would be safe.`;
    $('acceptBtn').disabled = false;
    $('declineBtn').disabled = false;

    const target = room.game.canTake;
    const button = $('takeBtn');
    button.hidden = target === null;
    button.disabled = false;
    if (target === null) return;
    const count = room.game.players[target].count;
    button.textContent = `✋ Ask for ${nameOf(target)}'s ${count} card${count === 1 ? '' : 's'}`;
  }

  function describe(e) {
    switch (e.kind) {
      case 'deal': return `Cards dealt. ${who(e.p)} ${verb(e.p, 'have', 'has')} the Ace of Spades.`;
      case 'play': return `${who(e.p)} ${verb(e.p, 'play', 'plays')} ${T.label(e.card)}${e.thulla ? ' (thulla!)' : ''}`;
      case 'thulla': return `${who(e.p)} ${verb(e.p, 'give', 'gives')} ${isMe(e.victim) ? 'you' : nameOf(e.victim)} a thulla!`;
      case 'pickup': return `${who(e.p)} ${verb(e.p, 'pick', 'picks')} up ${e.count} cards.`;
      case 'clean': return `${who(e.p)} ${verb(e.p, 'win', 'wins')} the trick. Cards discarded.`;
      case 'take': return `${who(e.p)} ${verb(e.p, 'take', 'takes')} ${isMe(e.target) ? 'your' : nameOf(e.target) + "'s"} ${e.count} card${e.count === 1 ? '' : 's'}. ${who(e.target)} ${verb(e.target, 'are', 'is')} safe!`;
      case 'ask': return `${who(e.p)} ${verb(e.p, 'ask', 'asks')} for ${isMe(e.target) ? 'your' : nameOf(e.target) + "'s"} cards.`;
      case 'refuse': return `${who(e.p)} ${verb(e.p, 'decline', 'declines')} to give ${verb(e.p, 'your', 'their')} cards.`;
      case 'safe': return `${who(e.p)} ${verb(e.p, 'are', 'is')} safe!`;
      case 'draw': return `${who(e.p)} ${verb(e.p, 'draw', 'draws')} a card from the discard pile${e.card ? ' (' + T.label(e.card) + ')' : ''}.`;
      default: return '';
    }
  }

  function banner(text) {
    const el = $('banner');
    el.textContent = text;
    el.classList.toggle('show', Boolean(text));
  }

  function turnText() {
    const game = room.game;
    if (game.loser !== null) return `${who(game.loser)} ${verb(game.loser, 'are', 'is')} the Bhabhi!`;
    if (game.turn === null) return '';
    if (game.request) return isMe(game.request.to) ? 'Answer the request below.' : `Waiting for ${nameOf(game.request.to)} to answer…`;
    if (!isMe(game.turn)) return `${nameOf(game.turn)}'s turn…`;
    const suit = game.trick.length ? game.trick[0].card.suit : null;
    if (!suit) return game.firstTrick ? 'You have the Ace of Spades. Play it to start.' : 'Your lead. Play any card.';
    if (game.hand.some((c) => c.suit === suit)) return `Your turn. Follow ${T.SYMBOL[suit]}.`;
    if (game.firstTrick) return `No ${T.SYMBOL[suit]}. Throw any card (no penalty on the first trick).`;
    return `No ${T.SYMBOL[suit]}! Give a thulla with any card.`;
  }

  function renderGame() {
    const game = room.game;
    // On a fresh page load or reconnect the old events are history, so stay quiet.
    const sameGame = seen && seen.code === room.code && seen.round === game.round;
    const lastSeq = sameGame ? seen.seq : 0;
    const fresh = game.events.filter((e) => e.seq > lastSeq);
    const audible = seen !== null;
    seen = { code: room.code, round: game.round, seq: game.events.length ? game.events[game.events.length - 1].seq : 0 };
    if (audible && fresh.some((e) => e.kind === 'thulla')) thullaSound();

    renderSeats();
    renderTrick();
    renderHand();
    renderTakeButton();
    banner(game.thulla ? 'THULLA!' : '');

    // Show what just happened, followed by whose turn it is.
    const news = game.events.slice(-4).filter((e) => ['thulla', 'pickup', 'clean', 'safe', 'draw', 'take', 'ask', 'refuse'].includes(e.kind));
    const last = game.events[game.events.length - 1];
    const recent = game.trick.length ? (game.thulla || (last && ['take', 'ask', 'refuse'].includes(last.kind)) ? news.slice(-1) : []) : news.slice(-2);
    $('status').textContent = [...recent.map(describe), turnText()].filter(Boolean).join(' ');

    const key = room.code + ':' + game.round;
    if (game.loser === null) {
      if ($('over').open) $('over').close();
    } else if (shownOver !== key) {
      shownOver = key;
      showOver();
    }
    if ($('over').open) renderOverButtons();
  }

  function renderOverButtons() {
    $('closeBtn').hidden = room.host;   // the host picks what happens next
    $('againBtn').hidden = !room.host;
    $('lobbyBtn').hidden = !room.host;
  }

  function showOver() {
    const { loser, safe } = room.game;
    $('overTitle').textContent = isMe(loser) ? 'You are the Bhabhi!' : `${nameOf(loser)} is the Bhabhi!`;
    $('overText').textContent = room.host ? 'Play again with the same lobby?' : 'Waiting for the host to start again…';
    const list = $('standings');
    list.textContent = '';
    for (const p of safe.concat(loser)) list.append(element('li', nameOf(p) + (p === loser ? ' (loses)' : '')));
    renderOverButtons();
    $('over').returnValue = '';
    $('over').showModal();
  }

  function update(message) {
    me = message.me;
    iceServers = message.iceServers;
    room = message.room;
    if (!room) {
      seen = null;
      renderHome();
      show('home');
    } else if (room.phase === 'lobby') {
      seen = { code: room.code, round: 0, seq: 0 };
      renderLobby();
      show('lobby');
    } else {
      show('game');
      renderGame();
    }
    voice.sync(room);
    renderVoiceButtons();
    // Someone who opened an invite link goes straight into that lobby once.
    if (invite && token) {
      const code = invite;
      invite = '';
      history.replaceState(null, '', location.pathname);
      if (!room) act('join', { code });
    }
  }

  /* ---------- buttons ---------- */

  $('createBtn').addEventListener('click', () => act('create', { drawWhenEmpty: $('drawInput').checked }));
  $('deckInput').addEventListener('change', () => act('setDecks', { decks: Number($('deckInput').value) }));
  $('voiceBtn').addEventListener('click', () => (voice.active ? voice.leave() : voice.start()));
  $('micBtn').addEventListener('click', () => voice.toggleMute());
  $('camBtn').addEventListener('click', () => voice.toggleCamera());
  $('joinForm').addEventListener('submit', (event) => {
    event.preventDefault();
    act('join', { code: $('codeInput').value });
  });
  $('botBtn').addEventListener('click', () => act('addBot'));
  $('startBtn').addEventListener('click', () => act('start'));
  $('copyBtn').addEventListener('click', async () => {
    const link = `${location.origin}${location.pathname}?code=${room.code}`;
    try {
      await navigator.clipboard.writeText(link);
      notify('Invite link copied.');
    } catch (e) {
      notify(link, true);
    }
  });
  $('leaveBtn').addEventListener('click', () => {
    if (room && room.phase === 'playing' && !confirm('Leave this game? A computer will play your cards.')) return;
    $('codeInput').value = '';
    act('leave');
  });
  $('takeBtn').addEventListener('click', () => {
    const from = room && room.game ? room.game.canTake : null;
    if (from === null) return;
    $('takeBtn').disabled = true;
    act('askCards', { from }).then(() => { $('takeBtn').disabled = false; });
  });
  for (const [id, accept] of [['acceptBtn', true], ['declineBtn', false]]) {
    $(id).addEventListener('click', () => {
      $('acceptBtn').disabled = true;
      $('declineBtn').disabled = true;
      act('answerCards', { accept });
    });
  }
  $('logoutBtn').addEventListener('click', signOut);
  $('soundBtn').addEventListener('click', () => {
    muted = !muted;
    store.set('thulla.muted', muted ? '1' : '0');
    renderSoundButton();
    thullaSound();   // lets you hear what it sounds like
  });
  $('rulesBtn').addEventListener('click', () => $('rules').showModal());
  $('over').addEventListener('cancel', (event) => { if (room && room.host) event.preventDefault(); });
  $('over').addEventListener('close', () => {
    if ($('over').returnValue === 'again') act('start');
    else if ($('over').returnValue === 'lobby') act('backToLobby');
  });

  renderSoundButton();
  setupGoogle();
  if (token) connect();
  else show('signin');
})();
