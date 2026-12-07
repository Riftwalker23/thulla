/* Thulla online: accounts, lobbies and the authoritative game. Run with: node server.js */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const T = require('./engine.js');
const { googleVerifier, sessions } = require('./auth.js');

const BOT_NAMES = ['Ali Bot', 'Sana Bot', 'Bilal Bot', 'Hira Bot', 'Usman Bot', 'Zara Bot', 'Omar Bot',
  'Ayesha Bot', 'Hamza Bot', 'Mina Bot', 'Danish Bot', 'Noor Bot', 'Faisal Bot', 'Iqra Bot', 'Saad Bot'];
const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const { MIN_PLAYERS, MAX_PLAYERS } = T;
const STATIC = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/ui.js': ['ui.js', 'text/javascript'],
  '/engine.js': ['engine.js', 'text/javascript'],
  '/voice.js': ['voice.js', 'text/javascript'],
  '/thulla.mp3': ['thulla.mp3', 'audio/mpeg'],   // optional: your own recording
};

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message); };

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return fallback;
  }
}

const STUN = { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] };

/* Servers that help two browsers reach each other for voice chat. A TURN relay is
   needed when their networks block a direct connection. */
function voiceServers(env) {
  const list = [STUN];
  const urls = (env.TURN_URLS || '').split(/[\s,]+/).filter(Boolean);
  if (urls.length && env.TURN_USERNAME && env.TURN_CREDENTIAL) {
    list.push({ urls, username: env.TURN_USERNAME.trim(), credential: env.TURN_CREDENTIAL.trim() });
  } else if (urls.length || env.TURN_USERNAME || env.TURN_CREDENTIAL) {
    console.warn('Voice relay ignored: set TURN_URLS, TURN_USERNAME and TURN_CREDENTIAL together.');
  }
  return list;
}

/* Settings that may be missing on a fresh machine live in config.json or the environment. */
function loadConfig() {
  const file = readJson(path.join(__dirname, 'config.json'), {});
  const dataDir = path.join(__dirname, 'data');
  let secret = process.env.SESSION_SECRET;
  if (!secret) {
    const secretFile = path.join(dataDir, 'secret.txt');
    fs.mkdirSync(dataDir, { recursive: true });
    if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));
    secret = fs.readFileSync(secretFile, 'utf8');
  }
  return {
    iceServers: voiceServers(process.env),
    clientId: process.env.GOOGLE_CLIENT_ID || file.googleClientId || '',
    port: Number(process.env.PORT) || 3000,
    accountsFile: path.join(dataDir, 'accounts.json'),
    secret,
  };
}

function createApp(options) {
  const clientId = options.clientId || '';
  const verify = options.verify || googleVerifier(clientId);
  const session = sessions(options.secret || crypto.randomBytes(32).toString('hex'));
  const delay = { bot: 800, clean: 1500, thulla: 2600, answer: 20000, away: 30000, abandoned: 30 * 60 * 1000, ...options.delays };
  const accountsFile = options.accountsFile || null;
  const iceServers = options.iceServers || [STUN];

  const accounts = accountsFile ? readJson(accountsFile, {}) : {};
  const rooms = new Map();       // code -> room
  const roomOf = new Map();      // userId -> code
  const streams = new Map();     // userId -> Set of open responses
  const awayTimers = new Map();  // userId -> timer
  const badCodes = new Map();    // userId -> recent wrong-code attempts

  function saveAccounts() {
    if (!accountsFile) return;
    fs.mkdirSync(path.dirname(accountsFile), { recursive: true });
    fs.writeFileSync(accountsFile, JSON.stringify(accounts, null, 2));
  }

  const profile = (id) => ({ id, ...accounts[id] });

  /* ---------- what each player is allowed to see ---------- */

  function viewFor(room, userId) {
    const seat = room.seats.findIndex((s) => s.id === userId);
    const view = {
      code: room.code,
      phase: room.phase,
      host: room.host === userId,
      you: seat,
      drawWhenEmpty: room.drawWhenEmpty,
      decks: room.decks,
      yourPeer: room.seats[seat].peer,
      seats: room.seats.map((s) => ({
        name: s.name,
        picture: s.picture,
        bot: s.bot,
        host: s.id === room.host,
        away: !s.bot && s.away,
        peer: s.peer,
        voice: s.voice,
        camera: s.camera,
      })),
      game: null,
    };
    const game = room.game;
    if (game) {
      view.game = {
        round: room.round,
        turn: game.turn,
        firstTrick: game.firstTrick,
        trick: game.trick,
        top: game.trick.length ? T.highestPlay(game).p : null,
        thulla: game.pending && game.pending.type === 'thulla' ? game.pending : null,
        players: game.players.map((p) => ({ count: p.hand.length, out: p.out })),
        safe: game.safe,
        loser: game.loser,
        discarded: game.waste.length,
        hand: game.players[seat].hand,
        // While your request is unanswered you wait before playing.
        legal: room.request && room.request.from === seat ? [] : T.legalMoves(game, seat).map((c) => c.id),
        canTake: room.request || room.asked === askKey(room, seat) ? null : T.takeTarget(game, seat),
        request: room.request,
        // Only the person who drew a card gets to know which one.
        events: room.events.map((e) => (e.card && e.private && e.p !== seat ? { ...e, card: null } : e)),
      };
    }
    return view;
  }

  function send(userId, message) {
    for (const res of streams.get(userId) || []) res.write(JSON.stringify(message) + '\n');
  }

  function stateMessage(userId) {
    const room = rooms.get(roomOf.get(userId));
    // Relay passwords go only to signed-in people who are in a lobby.
    return { type: 'state', me: profile(userId), room: room ? viewFor(room, userId) : null, iceServers: room ? iceServers : [] };
  }

  function broadcast(room) {
    for (const seat of room.seats) if (!seat.bot) send(seat.id, stateMessage(seat.id));
  }

  /* ---------- running the game ---------- */

  function log(room, event) {
    room.events.push({ seq: ++room.seq, ...event });
    if (room.events.length > 60) room.events.shift();
  }

  const isAutomatic = (seat) => seat.bot || seat.away;

  // Identifies one turn, so a refused player cannot keep asking during it.
  const askKey = (room, seat) => `${room.round}:${room.game.tricksPlayed}:${room.game.trick.length}:${seat}`;

  /* The next player's answer to "may I take your cards?". */
  function answer(room, accept) {
    const { from, to } = room.request;
    room.request = null;
    if (accept && T.takeTarget(room.game, from) === to) {
      const { count } = T.takeCards(room.game, from);
      log(room, { kind: 'take', p: from, target: to, count });
    } else {
      log(room, { kind: 'refuse', p: to, target: from });
    }
    broadcast(room);
    schedule(room);
  }

  /* Schedules the next thing the server has to do by itself. */
  function schedule(room) {
    clearTimeout(room.timer);
    room.timer = null;
    const game = room.game;
    if (!game || game.loser !== null) return;
    if (room.request) {
      // Computer players hand their cards over; a person who stays silent means no.
      const automatic = isAutomatic(room.seats[room.request.to]);
      room.timer = setTimeout(() => answer(room, automatic), automatic ? delay.bot : delay.answer);
    } else if (game.pending) {
      room.timer = setTimeout(() => finishTrick(room), delay[game.pending.type === 'thulla' ? 'thulla' : 'clean']);
    } else if (isAutomatic(room.seats[game.turn])) {
      room.timer = setTimeout(() => {
        move(room, game.turn, T.chooseCard(game, game.turn));
      }, delay.bot);
    }
  }

  function move(room, seat, cardId) {
    const { card, thulla } = T.play(room.game, seat, cardId);
    log(room, { kind: 'play', p: seat, card, thulla });
    if (thulla) log(room, { kind: 'thulla', p: seat, victim: room.game.pending.winner });
    broadcast(room);
    schedule(room);
  }

  function finishTrick(room) {
    const game = room.game;
    const result = T.resolve(game);
    log(room, { kind: result.type === 'thulla' ? 'pickup' : 'clean', p: result.winner, count: result.cards.length });
    for (const p of result.newlySafe) log(room, { kind: 'safe', p });
    if (result.drew) log(room, { kind: 'draw', p: result.winner, card: result.drew, private: true });
    if (game.loser !== null) {
      room.phase = 'over';
      for (const [i, seat] of room.seats.entries()) {
        if (seat.bot) continue;
        accounts[seat.id].played++;
        if (i === game.loser) accounts[seat.id].lost++;
      }
      saveAccounts();
    }
    broadcast(room);
    schedule(room);
  }

  /* ---------- lobby ---------- */

  function newCode() {
    let code;
    do {
      code = Array.from({ length: 5 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  // "peer" names a seat for voice chat without exposing the account id.
  const humanSeat = (userId) => ({
    id: userId, name: accounts[userId].name, picture: accounts[userId].picture, bot: false, away: false,
    peer: crypto.randomUUID(), voice: false, camera: false,
  });

  function botSeat(room, name) {
    const free = name || BOT_NAMES.find((n) => !room.seats.some((s) => s.name === n));
    return { id: 'bot-' + crypto.randomUUID(), name: free, picture: '', bot: true, away: false, peer: crypto.randomUUID(), voice: false, camera: false };
  }

  function destroy(room) {
    clearTimeout(room.timer);
    clearTimeout(room.expiry);
    for (const seat of room.seats) if (!seat.bot) roomOf.delete(seat.id);
    rooms.delete(room.code);
  }

  /* Rooms nobody is connected to are removed after a while. */
  function checkAbandoned(room) {
    clearTimeout(room.expiry);
    if (room.seats.some((s) => !s.bot && streams.has(s.id))) return;
    room.expiry = setTimeout(() => destroy(room), delay.abandoned);
    room.expiry.unref();
  }

  function leave(userId) {
    const room = rooms.get(roomOf.get(userId));
    if (!room) return;
    const index = room.seats.findIndex((s) => s.id === userId);
    roomOf.delete(userId);
    if (room.phase === 'lobby') room.seats.splice(index, 1);
    // Mid-game a computer takes over the cards, so the others can carry on.
    else room.seats[index] = botSeat(room, `${room.seats[index].name} (bot)`);

    const humans = room.seats.filter((s) => !s.bot);
    if (!humans.length) return destroy(room);
    if (room.host === userId) room.host = humans[0].id;
    broadcast(room);
    schedule(room);
  }

  function myRoom(userId) {
    return rooms.get(roomOf.get(userId)) || refuse('You are not in a lobby.');
  }

  function hostRoom(userId) {
    const room = myRoom(userId);
    if (room.host !== userId) refuse('Only the host can do that.');
    return room;
  }

  function deal(room) {
    if (room.seats.length < MIN_PLAYERS) refuse(`You need at least ${MIN_PLAYERS} players. Invite friends or add computer players.`);
    room.game = T.newGame(room.seats.map((s) => s.name), { drawWhenEmpty: room.drawWhenEmpty, decks: room.decks });
    room.phase = 'playing';
    room.round++;
    room.events = [];
    room.request = null;
    room.asked = '';
    log(room, { kind: 'deal', p: room.game.leader });
  }

  const actions = {
    create(userId, body) {
      leave(userId);
      const room = {
        code: newCode(), decks: 1, host: userId, phase: 'lobby', seats: [humanSeat(userId)],
        drawWhenEmpty: body.drawWhenEmpty !== false, game: null, events: [], seq: 0, round: 0, timer: null,
      };
      rooms.set(room.code, room);
      roomOf.set(userId, room.code);
      broadcast(room);
    },

    join(userId, body) {
      const recent = (badCodes.get(userId) || []).filter((t) => Date.now() - t < 60000);
      if (recent.length >= 10) refuse('Too many wrong codes. Wait a minute and try again.');
      const code = String(body.code || '').trim().toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        badCodes.set(userId, [...recent, Date.now()]);
        refuse('No lobby has that code.');
      }
      if (roomOf.get(userId) === code) return broadcast(room);
      if (room.phase !== 'lobby') refuse('That game has already started.');
      if (room.seats.length >= MAX_PLAYERS) refuse('That lobby is full.');
      leave(userId);
      room.seats.push(humanSeat(userId));
      roomOf.set(userId, code);
      clearTimeout(room.expiry);
      broadcast(room);
    },

    leave(userId) {
      leave(userId);
      send(userId, stateMessage(userId));
    },

    addBot(userId) {
      const room = hostRoom(userId);
      if (room.phase !== 'lobby') refuse('The game has already started.');
      if (room.seats.length >= MAX_PLAYERS) refuse('The lobby is full.');
      room.seats.push(botSeat(room));
      broadcast(room);
    },

    removeSeat(userId, body) {
      const room = hostRoom(userId);
      if (room.phase !== 'lobby') refuse('The game has already started.');
      const seat = Number.isInteger(body.seat) ? room.seats[body.seat] : null;
      if (!seat || seat.id === userId) refuse('That seat cannot be removed.');
      room.seats.splice(body.seat, 1);
      if (!seat.bot) {
        roomOf.delete(seat.id);
        send(seat.id, stateMessage(seat.id));
      }
      broadcast(room);
    },

    setDecks(userId, body) {
      const room = hostRoom(userId);
      if (room.phase !== 'lobby') refuse('The game has already started.');
      if (room.seats.length < MIN_PLAYERS) refuse(`Choose the decks once at least ${MIN_PLAYERS} players have joined.`);
      if (!Number.isInteger(body.decks) || body.decks < 1 || body.decks > T.MAX_DECKS) refuse(`Choose 1 to ${T.MAX_DECKS} decks.`);
      room.decks = body.decks;
      broadcast(room);
    },

    voice(userId, body) {
      const room = myRoom(userId);
      const seat = room.seats.find((s) => s.id === userId);
      seat.voice = body.on === true;
      seat.camera = seat.voice && body.camera === true;
      broadcast(room);
    },

    /* Passes voice connection details between two people in the same lobby. */
    signal(userId, body) {
      const room = myRoom(userId);
      const from = room.seats.find((s) => s.id === userId);
      const to = room.seats.find((s) => s.peer === body.to);
      if (!from.voice || !to || !to.voice || to === from) return;
      if (!body.data || typeof body.data !== 'object') refuse('Bad request.');
      send(to.id, { type: 'signal', from: from.peer, data: body.data });
    },

    start(userId) {
      const room = hostRoom(userId);
      if (room.phase === 'playing') refuse('The game has already started.');
      deal(room);
      broadcast(room);
      schedule(room);
    },

    backToLobby(userId) {
      const room = hostRoom(userId);
      if (room.phase !== 'over') refuse('Finish the game first.');
      room.phase = 'lobby';
      room.game = null;
      room.events = [];
      // Seats left behind by people who quit are cleared out.
      room.seats = room.seats.filter((s) => !s.name.endsWith(' (bot)'));
      broadcast(room);
    },

    askCards(userId, body) {
      const room = myRoom(userId);
      const game = room.game;
      const seat = room.seats.findIndex((s) => s.id === userId);
      const target = game ? T.takeTarget(game, seat) : null;
      // "from" guards against the table having changed since the button was pressed.
      if (target === null || body.from !== target || room.request || room.asked === askKey(room, seat)) {
        refuse('You cannot take those cards now.');
      }
      room.asked = askKey(room, seat);
      room.request = { from: seat, to: target };
      log(room, { kind: 'ask', p: seat, target });
      broadcast(room);
      schedule(room);
    },

    answerCards(userId, body) {
      const room = myRoom(userId);
      const seat = room.seats.findIndex((s) => s.id === userId);
      if (!room.request || room.request.to !== seat) refuse('There is no request for you.');
      answer(room, body.accept === true);
    },

    play(userId, body) {
      const room = myRoom(userId);
      const game = room.game;
      const seat = room.seats.findIndex((s) => s.id === userId);
      if (!game || !T.legalMoves(game, seat).some((c) => c.id === body.card)) refuse('You cannot play that card now.');
      if (room.request) refuse('Wait for an answer to your card request.');
      move(room, seat, body.card);
    },
  };

  /* ---------- connections ---------- */

  function setAway(userId, away) {
    const room = rooms.get(roomOf.get(userId));
    if (!room) return;
    const seat = room.seats.find((s) => s.id === userId);
    if (seat.away === away) return;
    seat.away = away;
    broadcast(room);
    schedule(room);
  }

  function openStream(userId, req, res) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    if (!streams.has(userId)) streams.set(userId, new Set());
    streams.get(userId).add(res);
    clearTimeout(awayTimers.get(userId));
    const room = rooms.get(roomOf.get(userId));
    if (room) clearTimeout(room.expiry);
    setAway(userId, false);
    res.write(JSON.stringify(stateMessage(userId)) + '\n');
    const heartbeat = setInterval(() => res.write('{"type":"ping"}\n'), 20000);

    res.on('close', () => {
      clearInterval(heartbeat);
      const open = streams.get(userId);
      open.delete(res);
      if (open.size) return;
      streams.delete(userId);
      // The browser tab is gone, so its voice connections are too.
      const talking = rooms.get(roomOf.get(userId));
      const mySeat = talking && talking.seats.find((s) => s.id === userId);
      if (mySeat && mySeat.voice) {
        mySeat.voice = false;
        mySeat.camera = false;
        broadcast(talking);
      }
      // Give them time to come back (refresh, weak signal) before a bot plays for them.
      const timer = setTimeout(() => setAway(userId, true), delay.away);
      timer.unref();
      awayTimers.set(userId, timer);
      const current = rooms.get(roomOf.get(userId));
      if (current) checkAbandoned(current);
    });
  }

  /* ---------- http ---------- */

  function reply(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let text = '';
      req.on('data', (chunk) => {
        text += chunk;
        if (text.length > 40000) req.destroy();
      });
      req.on('end', () => {
        try { resolve(JSON.parse(text || '{}') || {}); } catch (e) { reject(new Refused('Bad request.')); }
      });
      req.on('error', reject);
    });
  }

  function userFrom(req) {
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    const userId = session.read(token);
    return userId && Object.hasOwn(accounts, userId) ? userId : null;
  }

  async function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && pathname === '/config') return reply(res, 200, { googleClientId: clientId });

    if (req.method === 'GET' && Object.hasOwn(STATIC, pathname)) {
      const [file, type] = STATIC[pathname];
      return fs.readFile(path.join(__dirname, file), (err, data) => {
        if (err) return reply(res, 404, { error: 'Not found' });
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
        res.end(data);
      });
    }

    // Signing in with Google is the only way an account gets created.
    if (req.method === 'POST' && pathname === '/api/login') {
      const body = await readBody(req);
      let user;
      try { user = await verify(body.credential); } catch (e) {
        console.warn('Sign-in rejected:', e.message);
        return reply(res, 401, { error: 'Google sign-in failed. Please try again.' });
      }
      const existing = accounts[user.id] || { played: 0, lost: 0, createdAt: new Date().toISOString() };
      accounts[user.id] = { ...existing, name: String(user.name).slice(0, 20), picture: user.picture };
      saveAccounts();
      return reply(res, 200, { token: session.issue(user.id) });
    }

    const userId = userFrom(req);
    if (pathname.startsWith('/api/') && !userId) return reply(res, 401, { error: 'Please sign in.' });

    if (req.method === 'GET' && pathname === '/api/events') return openStream(userId, req, res);

    if (req.method === 'POST' && pathname === '/api/action') {
      const body = await readBody(req);
      if (!Object.hasOwn(actions, body.type)) refuse('Unknown action.');
      actions[body.type](userId, body);
      return reply(res, 200, { ok: true });
    }

    return reply(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!(e instanceof Refused)) console.error(e);
      if (!res.headersSent) reply(res, e instanceof Refused ? 400 : 500, { error: e instanceof Refused ? e.message : 'Something went wrong.' });
    });
  });

  server.on('close', () => {
    for (const room of [...rooms.values()]) destroy(room);
    for (const timer of awayTimers.values()) clearTimeout(timer);
  });

  return server;
}

module.exports = { createApp, voiceServers };

if (require.main === module) {
  const config = loadConfig();
  createApp(config).listen(config.port, () => {
    console.log(`Thulla is running at http://localhost:${config.port}`);
    if (!config.clientId) console.log('Google sign-in is not set up yet. See README.md.');
  });
}
