// Run with: node test.js
const assert = require('assert');
const T = require('./engine.js');

function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const card = (id) => ({ id, suit: id[0], rank: Number(id.slice(1)) });

/* A mid-game position with chosen hands, so single rules can be checked. */
function position(hands, options = {}) {
  const state = T.newGame(hands.map((_, i) => 'P' + i), { rng: seeded(1), ...options });
  hands.forEach((hand, i) => Object.assign(state.players[i], { hand: hand.map(card), out: false }));
  Object.assign(state, { firstTrick: false, trick: [], order: hands.map((_, i) => i), leader: 0, turn: 0 });
  state.waste = [card('D2'), card('D3')];
  return state;
}

// Ace of Spades opens, and the first trick never penalises anyone.
{
  const s = T.newGame(['a', 'b', 'c', 'd'], { rng: seeded(7) });
  assert.deepStrictEqual(T.legalMoves(s, s.turn).map((c) => c.id), ['S14']);
  assert.ok(s.players.every((p) => p.hand.length === 13));
}

// With two decks, equal top cards: the one played first keeps the trick.
{
  const s = position([['H14', 'C2'], ['H14', 'C3'], ['S4', 'C4']]);
  s.players[1].hand = [{ id: 'H14.1', suit: 'H', rank: 14 }, card('C3')];
  T.play(s, 0, 'H14');
  T.play(s, 1, 'H14.1');
  T.play(s, 2, 'S4');
  assert.strictEqual(s.pending.winner, 0);
  assert.strictEqual(T.makeDeck(3).length, 156);
}

// Must follow suit.
{
  const s = position([['H5', 'C2'], ['H9', 'C3'], ['H2']]);
  T.play(s, 0, 'H5');
  assert.deepStrictEqual(T.legalMoves(s, 1).map((c) => c.id), ['H9']);
}

// Thulla ends the trick at once; highest card of the led suit picks everything up.
{
  const s = position([['H5', 'C2'], ['H9', 'C3'], ['S4', 'C4'], ['H14']]);
  T.play(s, 0, 'H5');
  T.play(s, 1, 'H9');
  assert.ok(T.play(s, 2, 'S4').thulla);
  assert.strictEqual(s.pending.winner, 1);
  T.resolve(s);
  assert.deepStrictEqual(s.players[1].hand.map((c) => c.id).sort(), ['C3', 'H5', 'H9', 'S4']);
  assert.strictEqual(s.turn, 1);
}

// Clean trick is discarded and the highest card leads.
{
  const s = position([['H5', 'C2'], ['H9', 'C3'], ['H2', 'C4']]);
  ['H5', 'H9', 'H2'].forEach((id, i) => T.play(s, i, id));
  T.resolve(s);
  assert.strictEqual(s.waste.length, 5);
  assert.strictEqual(s.turn, 1);
}

// Winning with your last card: draw from the discard pile and lead it.
{
  const s = position([['H14'], ['H9', 'C3'], ['H2', 'C4']]);
  ['H14', 'H9', 'H2'].forEach((id, i) => T.play(s, i, id));
  const r = T.resolve(s);
  assert.ok(r.drew);
  assert.strictEqual(s.players[0].out, false);
  assert.strictEqual(s.turn, 0);
}

// Same spot with the draw rule off: that player is safe, the next one leads.
{
  const s = position([['H14'], ['H9', 'C3'], ['H2', 'C4']], { drawWhenEmpty: false });
  ['H14', 'H9', 'H2'].forEach((id, i) => T.play(s, i, id));
  T.resolve(s);
  assert.deepStrictEqual(s.safe, [0]);
  assert.strictEqual(s.turn, 1);
}

// Last player left holding cards loses.
{
  const s = position([['H9'], ['H5'], ['H2', 'C4']], { drawWhenEmpty: false });
  ['H9', 'H5', 'H2'].forEach((id, i) => T.play(s, i, id));
  T.resolve(s);
  assert.strictEqual(s.loser, 2);
}

// Taking the next player's hand: they are safe and the turn order skips them.
{
  const s = position([['H5', 'C2'], ['H9', 'C3'], ['H2', 'C4'], ['H3']]);
  assert.strictEqual(T.takeTarget(s, 0), 1);
  assert.strictEqual(T.takeTarget(s, 1), null, 'only on your turn');
  assert.deepStrictEqual(T.takeCards(s, 0), { target: 1, count: 2 });
  assert.strictEqual(s.players[0].hand.length, 4);
  assert.deepStrictEqual(s.safe, [1]);
  T.play(s, 0, 'H5');
  assert.strictEqual(s.turn, 2);
  T.play(s, 2, 'H2');
  assert.strictEqual(T.takeTarget(s, 3), null, 'next player already played');
}

// Only a hand of 3 cards or fewer can be taken.
{
  const s = position([['H5'], ['H9', 'C3', 'C5'], ['H2']]);
  assert.strictEqual(T.takeTarget(s, 0), 1);
  s.players[1].hand.push(card('C6'));
  assert.strictEqual(T.takeTarget(s, 0), null);
}

// Not in the first trick, and not with two players left.
{
  const s = T.newGame(['a', 'b', 'c'], { rng: seeded(3) });
  assert.strictEqual(T.takeTarget(s, s.turn), null);
  const two = position([['H5'], ['H9'], ['H2']]);
  two.players[2].out = true;
  assert.strictEqual(T.takeTarget(two, 0), null);
}

// Full bot games: every game ends and the 52 cards are never lost or duplicated.
const games = 3000;
let longest = 0;
let botLosses = 0;
let randomGames = 0;
for (let g = 0; g < games; g++) {
  const rng = seeded(g + 100);
  const n = T.MIN_PLAYERS + (g % (T.MAX_PLAYERS - T.MIN_PLAYERS + 1));
  const mixed = Math.floor(g / 6) % 2 === 0; // seat 0 plays random legal cards to compare against the bot
  const decks = g < 2000 ? 1 : 2 + (g % 3); // the last third uses 2 to 4 decks
  const s = T.newGame(Array.from({ length: n }, (_, i) => 'P' + i), { rng, decks, drawWhenEmpty: g % 4 < 2 });
  let moves = 0;
  while (s.loser === null) {
    if (s.pending) T.resolve(s);
    else {
      if (g % 5 === 0 && T.takeTarget(s, s.turn) !== null && rng() < 0.05) T.takeCards(s, s.turn);
      const legal = T.legalMoves(s, s.turn);
      assert.ok(legal.length, `no legal move in game ${g}`);
      const id = mixed && s.turn === 0 ? legal[Math.floor(rng() * legal.length)].id : T.chooseCard(s, s.turn);
      T.play(s, s.turn, id);
    }
    const all = [...s.waste, ...s.trick.map((t) => t.card), ...s.players.flatMap((p) => p.hand)];
    assert.strictEqual(all.length, 52 * decks, `card count in game ${g}`);
    assert.strictEqual(new Set(all.map((c) => c.id)).size, 52 * decks, `duplicate card in game ${g}`);
    assert.ok(++moves < 40000, `game ${g} never ended`);
  }
  assert.strictEqual(s.safe.length, n - 1);
  longest = Math.max(longest, s.tricksPlayed);
  if (mixed && n === 4 && decks === 1) {
    randomGames++;
    if (s.loser === 0) botLosses++;
  }
}
console.log(`All rule checks passed. ${games} full games, longest ${longest} tricks.`);
console.log(`A random player against 3 bots lost ${Math.round((100 * botLosses) / randomGames)}% of ${randomGames} games (25% = no better than random).`);
