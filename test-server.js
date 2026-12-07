// Run with: node test-server.js
// Checks sign-in verification, then plays a full lobby game over HTTP with several players.
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { createApp, voiceServers } = require('./server.js');
const { googleVerifier, sessions } = require('./auth.js');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function checkAuth() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1' };
  const verify = googleVerifier('my-app', async () => ({ keys: [jwk], ttl: 60000 }));
  const claims = { iss: 'https://accounts.google.com', aud: 'my-app', sub: '42', given_name: 'Wa', exp: Date.now() / 1000 + 60 };
  const token = (payload, header = { alg: 'RS256', kid: 'k1' }) => {
    const body = `${b64(header)}.${b64(payload)}`;
    return `${body}.${crypto.sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
  };

  assert.strictEqual((await verify(token(claims))).id, '42');
  await assert.rejects(verify(token({ ...claims, aud: 'other-app' })), /another app/);
  await assert.rejects(verify(token({ ...claims, exp: 1 })), /expired/);
  await assert.rejects(verify(token({ ...claims, iss: 'evil.example' })), /issuer/);
  await assert.rejects(verify(token(claims, { alg: 'none', kid: 'k1' })), /algorithm/);
  const forged = token(claims).split('.');
  forged[1] = b64({ ...claims, sub: 'someone-else' });
  await assert.rejects(verify(forged.join('.')), /signature/);

  const s = sessions('secret');
  const good = s.issue('42');
  assert.strictEqual(s.read(good), '42');
  assert.strictEqual(s.read(good.replace('42', '43')), null);
  assert.strictEqual(sessions('other').read(good), null);
}

async function checkGame() {
  // Stand-in for Google, used only by this test.
  const verify = async (name) => {
    if (!name) throw new Error('no credential');
    return { id: 'id' + name, name, picture: '' };
  };
  const server = createApp({ verify, delays: { bot: 2, clean: 2, thulla: 2, away: 40 } });
  await new Promise((done) => server.listen(0, done));
  const base = `http://127.0.0.1:${server.address().port}`;

  const post = async (path, body, token) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: token ? { Authorization: 'Bearer ' + token } : {},
      body: JSON.stringify(body),
    });
    return { status: res.status, ...(await res.json()) };
  };

  async function player(name) {
    const { token } = await post('/api/login', { credential: name });
    const abort = new AbortController();
    const res = await fetch(base + '/api/events', { headers: { Authorization: 'Bearer ' + token }, signal: abort.signal });
    const p = { name, token, signals: [], state: null, thullas: new Set(), onState: null, close: () => abort.abort() };
    p.act = (type, extra) => post('/api/action', { type, ...extra }, token);
    (async () => {
      let buffer = '';
      try {
        for await (const chunk of res.body) {
          buffer += Buffer.from(chunk).toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop();
          for (const line of lines) {
            const message = JSON.parse(line);
            if (message.type === 'signal') p.signals.push({ from: message.from, data: message.data });
            if (message.type !== 'state') continue;
            p.state = message;
            if (p.onState) p.onState(message);
          }
        }
      } catch (e) {
        if (e.name !== 'AbortError') throw e;
      }
    })();
    await until(() => p.state);
    return p;
  }

  async function until(check, ms = 20000) {
    const end = Date.now() + ms;
    while (!check()) {
      assert.ok(Date.now() < end, 'timed out');
      await new Promise((done) => setTimeout(done, 3));
    }
  }

  // No account without Google, and no access without an account.
  assert.strictEqual((await post('/api/login', {})).status, 401);
  assert.strictEqual((await post('/api/action', { type: 'create' })).status, 401);
  assert.strictEqual((await post('/api/action', { type: 'create' }, 'id.9999999999999.fake')).status, 401);
  for (const secret of ['/server.js', '/config.json', '/data/accounts.json', '/..%2fserver.js']) {
    assert.strictEqual((await fetch(base + secret)).status, 404, secret);
  }

  const relay = voiceServers({ TURN_URLS: 'turn:a:80, turns:a:443', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'p' });
  assert.deepStrictEqual(relay[1], { urls: ['turn:a:80', 'turns:a:443'], username: 'u', credential: 'p' });
  assert.strictEqual(voiceServers({}).length, 1);
  assert.ok(!('iceServers' in await (await fetch(base + '/config')).json()), 'relay details are not public');

  const host = await player('Host');
  assert.deepStrictEqual(host.state.iceServers, []);
  const friend = await player('Friend');
  const third = await player('Third');
  await host.act('create');
  await until(() => host.state.room);
  const { code } = host.state.room;
  assert.match(code, /^[A-Z2-9]{5}$/);

  assert.match((await friend.act('join', { code: 'ZZZZZ0' })).error, /No lobby/);
  await friend.act('join', { code: code.toLowerCase() });
  assert.match((await host.act('start')).error, /at least 3/);
  assert.match((await host.act('setDecks', { decks: 2 })).error, /at least 3/);
  await third.act('join', { code });
  assert.match((await friend.act('start')).error, /Only the host/);
  await host.act('addBot');
  await until(() => friend.state.room && friend.state.room.seats.length === 4);
  // No size is chosen up front: seats keep opening until the table limit.
  for (let seats = 4; seats < 16; seats++) assert.ok((await host.act('addBot')).ok);
  await until(() => host.state.room.seats.length === 16);
  assert.strictEqual(new Set(host.state.room.seats.map((s) => s.name)).size, 16);
  assert.match((await host.act('addBot')).error, /full/);
  const late = await player('Late');
  assert.match((await late.act('join', { code })).error, /full/);
  for (let seat = 15; seat >= 4; seat--) await host.act('removeSeat', { seat });
  await until(() => friend.state.room.seats.length === 4);
  assert.match((await friend.act('setDecks', { decks: 2 })).error, /Only the host/);
  assert.match((await host.act('setDecks', { decks: 9 })).error, /1 to 4/);
  await host.act('setDecks', { decks: 2 });
  await until(() => friend.state.room.decks === 2);

  // Voice: details travel only between two lobby members who both joined voice.
  const peerOf = (p) => p.state.room.yourPeer;
  await friend.act('signal', { to: peerOf(host), data: { n: 0 } });
  await host.act('voice', { on: true });
  await friend.act('voice', { on: true });
  await friend.act('signal', { to: peerOf(host), data: { n: 1 } });
  await until(() => host.signals.length);
  assert.deepStrictEqual(host.signals, [{ from: peerOf(friend), data: { n: 1 } }]);
  assert.strictEqual(third.signals.length, 0);
  assert.match((await late.act('signal', { to: peerOf(host), data: {} })).error, /not in a lobby/);
  late.close();
  assert.ok(!JSON.stringify(friend.state.room).includes('idHost'), 'account ids stay private');

  // Camera is shown to the others, and only while in the call.
  const hostSeat = () => friend.state.room.seats[0];
  await host.act('voice', { on: true, camera: true });
  await until(() => hostSeat().camera);
  await host.act('voice', { on: false, camera: true });
  await until(() => !hostSeat().voice);
  assert.strictEqual(hostSeat().camera, false);
  await host.act('voice', { on: true });

  const people = [host, friend, third];
  let leaks = 0;
  for (const p of people) {
    p.onState = ({ room }) => {
      const game = room && room.game;
      if (!game) return;
      // You get your own cards and nobody else's.
      if (game.hand.length !== game.players[room.you].count) leaks++;
      if (game.players.some((q) => 'hand' in q)) leaks++;
      if (game.events.some((e) => e.kind === 'draw' && e.card && e.p !== room.you)) leaks++;
      for (const e of game.events) if (e.kind === 'thulla') p.thullas.add(e.seq);
      if (game.request && game.request.to === room.you && p.answered !== game.events.at(-1).seq) {
        p.answered = game.events.at(-1).seq;
        // Say no the first time, yes after that.
        p.act('answerCards', { accept: Boolean(p.declined) });
        p.declined = true;
        return;
      }
      if (game.canTake !== null) {
        assert.ok(game.players[game.canTake].count <= 3, 'only small hands can be asked for');
        const key = JSON.stringify([game.round, game.events.at(-1).seq]);
        if (p.askedAt !== key) {
          p.askedAt = key;
          p.act('askCards', { from: game.canTake }).then((r) => { if (r.ok) p.asks = (p.asks || 0) + 1; });
          return;
        }
      }
      if (game.legal.length && p.last !== JSON.stringify([game.round, game.events.at(-1).seq])) {
        p.last = JSON.stringify([game.round, game.events.at(-1).seq]);
        p.act('play', { card: game.legal[0] });
      }
    };
  }

  await host.act('start');
  await until(() => host.state.room.game);
  const dealt = host.state.room.game.players.reduce((sum, q) => sum + q.count, 0);
  assert.ok(dealt > 52, 'two decks are in play');
  await until(() => people.every((p) => p.state.room.phase === 'over'), 90000);
  assert.strictEqual(leaks, 0);
  assert.match((await host.act('askCards', { from: 1 })).error, /cannot take/);
  assert.match((await host.act('answerCards', { accept: true })).error, /no request/);
  console.log('Card requests sent:', people.reduce((sum, p) => sum + (p.asks || 0), 0));
  assert.deepStrictEqual([...host.thullas], [...friend.thullas], 'everyone hears the same thullas');
  assert.match((await friend.act('join', { code: 'NOPE1' })).error, /No lobby/);
  assert.strictEqual(host.state.me.played, 1);

  // A disconnected player is covered by a computer so the game still finishes.
  third.onState = null;
  third.close();
  await until(() => host.state.room.seats.every((s) => s.name !== 'Third' || !s.voice));
  await host.act('start');
  await until(() => host.state.room.phase === 'over' && host.state.room.game.round === 2, 90000);

  // Leaving mid-lobby hands the host role on.
  await host.act('backToLobby');
  await until(() => friend.state.room.phase === 'lobby');
  await host.act('leave');
  await until(() => friend.state.room.host && !host.state.room);

  people.forEach((p) => p.close());
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}

(async () => {
  await checkAuth();
  await checkGame();
  console.log('Sign-in, lobby and online game checks passed.');
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
