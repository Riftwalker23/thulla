/* Thulla (Bhabhi / Get Away) rules engine and computer players. No DOM code here. */
(function (root) {
  'use strict';

  const SUITS = ['S', 'H', 'C', 'D'];
  const SYMBOL = { S: '♠', H: '♥', C: '♣', D: '♦' };
  const RANK_LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  const ACE_OF_SPADES = 'S14';
  const MAX_DECKS = 4;
  const MIN_PLAYERS = 3;
  const MAX_PLAYERS = 16;   // one deck still deals everyone at least 3 cards
  const TAKE_LIMIT = 3;   // you may only take a hand of this many cards or fewer
  const isAceOfSpades = (card) => card.suit === 'S' && card.rank === 14;

  const label = (card) => (RANK_LABEL[card.rank] || String(card.rank)) + SYMBOL[card.suit];

  /* Extra decks get a ".1", ".2" ... suffix so every card keeps a unique id. */
  function makeDeck(decks = 1) {
    const cards = [];
    for (let d = 0; d < decks; d++) {
      for (const suit of SUITS) {
        for (let rank = 2; rank <= 14; rank++) cards.push({ id: suit + rank + (d ? '.' + d : ''), suit, rank });
      }
    }
    return cards;
  }

  function shuffle(list, rng) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  function sortHand(hand) {
    return hand.sort((a, b) => SUITS.indexOf(a.suit) - SUITS.indexOf(b.suit) || a.rank - b.rank);
  }

  function newGame(names, options = {}) {
    const rng = options.rng || Math.random;
    const n = names.length;
    if (n < MIN_PLAYERS || n > MAX_PLAYERS) throw new Error(`Thulla needs ${MIN_PLAYERS} to ${MAX_PLAYERS} players`);
    const decks = options.decks || 1;
    if (!Number.isInteger(decks) || decks < 1 || decks > MAX_DECKS) throw new Error('Use 1 to ' + MAX_DECKS + ' decks');

    const players = names.map((name) => ({
      name,
      hand: [],
      out: false,
      voids: {},          // suits this player is publicly known not to hold
      known: new Set(),   // card ids everyone saw this player pick up or draw
    }));

    // Random first seat so the extra cards don't always go to the same people.
    const start = Math.floor(rng() * n);
    shuffle(makeDeck(decks), rng).forEach((card, i) => players[(start + i) % n].hand.push(card));
    players.forEach((p) => sortHand(p.hand));

    const leader = players.findIndex((p) => p.hand.some((c) => c.id === ACE_OF_SPADES));
    const state = {
      players,
      rng,
      decks,
      drawWhenEmpty: options.drawWhenEmpty !== false,
      waste: [],
      trick: [],
      order: [],
      leader,
      turn: leader,
      firstTrick: true,
      pending: null,      // set when a trick is complete and waiting to be resolved
      safe: [],           // player indexes, in the order they got away
      loser: null,
      tricksPlayed: 0,
    };
    startTrick(state, leader);
    return state;
  }

  function startTrick(state, leader) {
    const n = state.players.length;
    state.trick = [];
    state.order = [];
    for (let i = 0; i < n; i++) {
      const p = (leader + i) % n;
      if (!state.players[p].out && state.players[p].hand.length) state.order.push(p);
    }
    state.leader = leader;
    state.turn = leader;
  }

  const leadSuit = (state) => (state.trick.length ? state.trick[0].card.suit : null);

  /* The play currently holding the highest card of the led suit. */
  function highestPlay(state) {
    const suit = leadSuit(state);
    let best = null;
    for (const play of state.trick) {
      if (play.card.suit === suit && (!best || play.card.rank > best.card.rank)) best = play;
    }
    return best;
  }

  function legalMoves(state, p) {
    if (state.loser !== null || state.pending || state.turn !== p) return [];
    const hand = state.players[p].hand;
    if (state.firstTrick && !state.trick.length) return hand.filter(isAceOfSpades);
    const suit = leadSuit(state);
    if (!suit) return hand.slice();
    const following = hand.filter((c) => c.suit === suit);
    return following.length ? following : hand.slice();
  }

  function play(state, p, cardId) {
    const card = legalMoves(state, p).find((c) => c.id === cardId);
    if (!card) throw new Error('Illegal move: ' + cardId);

    const player = state.players[p];
    const suit = leadSuit(state);
    player.hand.splice(player.hand.indexOf(card), 1);
    player.known.delete(card.id);
    state.trick.push({ p, card });

    const offSuit = suit !== null && card.suit !== suit;
    if (offSuit) player.voids[suit] = true;

    if (offSuit && !state.firstTrick) {
      // Thulla: the trick stops here, nobody else plays.
      state.pending = { type: 'thulla', winner: highestPlay(state).p, by: p };
      state.turn = null;
    } else if (state.trick.length === state.order.length) {
      state.pending = { type: state.firstTrick ? 'first' : 'clean', winner: highestPlay(state).p };
      state.turn = null;
    } else {
      state.turn = state.order[state.trick.length];
    }
    return { card, thulla: offSuit && !state.firstTrick };
  }

  /* House rule: on your turn, if the player after you holds TAKE_LIMIT cards or fewer,
     you may take them all and that player is safe. Returns their index, or null. */
  function takeTarget(state, p) {
    if (state.loser !== null || state.pending || state.turn !== p || state.firstTrick) return null;
    // With only two players left, taking the other hand would just lose you the game.
    if (state.players.filter((pl) => !pl.out).length < 3) return null;
    const n = state.players.length;
    for (let i = 1; i < n; i++) {
      const target = (p + i) % n;
      const player = state.players[target];
      const played = state.trick.some((t) => t.p === target);
      if (player.out || (!player.hand.length && !played)) continue;
      // Not once their card is already on the table, or while they hold too many.
      return played || player.hand.length > TAKE_LIMIT ? null : target;
    }
    return null;
  }

  function takeCards(state, p) {
    const target = takeTarget(state, p);
    if (target === null) throw new Error('You cannot take cards now');
    const me = state.players[p];
    const other = state.players[target];
    const count = other.hand.length;
    me.hand.push(...other.hand);
    sortHand(me.hand);
    for (const id of other.known) me.known.add(id);
    // Others can't see what moved, so a void stays certain only if both lacked the suit.
    for (const suit of SUITS) if (!other.voids[suit]) delete me.voids[suit];
    other.hand = [];
    other.known.clear();
    other.out = true;
    state.safe.push(target);
    state.order = state.order.filter((i) => i !== target);
    return { target, count };
  }

  /* Hand out or discard the finished trick, then set up the next one. */
  function resolve(state) {
    const pending = state.pending;
    if (!pending) throw new Error('No trick to resolve');
    const { type, winner } = pending;
    const winnerPlayer = state.players[winner];
    const cards = state.trick.map((t) => t.card);
    const result = { type, winner, by: pending.by, cards, drew: null, newlySafe: [], nextLeader: null };

    if (type === 'thulla') {
      for (const card of cards) {
        winnerPlayer.hand.push(card);
        winnerPlayer.known.add(card.id);
        delete winnerPlayer.voids[card.suit];
      }
      sortHand(winnerPlayer.hand);
    } else {
      state.waste.push(...cards);
    }

    // Everyone who emptied their hand is safe, except a trick winner who still has to lead.
    const othersHoldCards = state.players.some((pl, i) => i !== winner && !pl.out && pl.hand.length);
    const winnerEmpty = winnerPlayer.hand.length === 0;
    const mustDraw = winnerEmpty && othersHoldCards && state.drawWhenEmpty;
    const loserIsWinner = winnerEmpty && !othersHoldCards;

    const finishing = state.order.concat(state.players.map((_, i) => i).filter((i) => !state.order.includes(i)));
    for (const i of finishing) {
      const pl = state.players[i];
      if (pl.out || pl.hand.length) continue;
      if (i === winner && (mustDraw || loserIsWinner)) continue;
      pl.out = true;
      state.safe.push(i);
      result.newlySafe.push(i);
    }

    if (mustDraw) {
      const [card] = state.waste.splice(Math.floor(state.rng() * state.waste.length), 1);
      winnerPlayer.hand.push(card);
      result.drew = card;
    }

    state.pending = null;
    state.firstTrick = false;
    state.tricksPlayed++;
    state.trick = [];

    const remaining = state.players.map((_, i) => i).filter((i) => !state.players[i].out);
    if (remaining.length === 1) {
      state.loser = remaining[0];
      state.turn = null;
      state.order = [];
      return result;
    }

    let leader = winner;
    while (state.players[leader].out) leader = (leader + 1) % state.players.length;
    startTrick(state, leader);
    result.nextLeader = leader;
    return result;
  }

  /* ---------- Computer players ----------
     They only use what a person at the table could know: their own hand, the
     cards on the table, the discard pile, picked-up cards and shown voids. */

  function unseenCount(state, me, suit) {
    const gone = state.waste.filter((c) => c.suit === suit).length;
    const mine = state.players[me].hand.filter((c) => c.suit === suit).length;
    const onTable = state.trick.filter((t) => t.card.suit === suit).length;
    return 13 * state.decks - gone - mine - onTable;
  }

  /* Rough chance that at least one of `others` cannot follow `suit`. */
  function thullaRisk(state, me, suit, others) {
    if (!others.length || state.firstTrick) return 0;
    if (others.some((i) => state.players[i].voids[suit])) return 1;

    let unseen = unseenCount(state, me, suit);
    let safeChance = 1;
    const unsure = [];
    for (const i of others) {
      const known = [...state.players[i].known].filter((id) => id[0] === suit).length;
      if (known) unseen -= known;
      else unsure.push(i);
    }
    const hiddenTotal = state.players.reduce((sum, pl, i) => sum + (i === me ? 0 : pl.hand.length - pl.known.size), 0);
    for (const i of unsure) {
      const hidden = state.players[i].hand.length - state.players[i].known.size;
      const share = hiddenTotal > 0 ? Math.max(unseen, 0) / hiddenTotal : 0;
      safeChance *= 1 - Math.pow(1 - Math.min(share, 1), hidden);
    }
    return 1 - safeChance;
  }

  const lowest = (cards) => cards.reduce((a, b) => (b.rank < a.rank ? b : a));
  const highest = (cards) => cards.reduce((a, b) => (b.rank > a.rank ? b : a));

  function chooseCard(state, me) {
    const moves = legalMoves(state, me);
    if (moves.length === 1) return moves[0].id;

    const hand = state.players[me].hand;
    const count = (suit) => hand.filter((c) => c.suit === suit).length;
    const suit = leadSuit(state);

    // Opening spade trick has no penalty, so throw away the worst card.
    // Off-suit (thulla) does the same: shed high cards, ideally emptying a suit.
    if (suit && moves[0].suit !== suit) {
      return moves.slice().sort((a, b) => (b.rank - count(b.suit) * 1.5) - (a.rank - count(a.suit) * 1.5))[0].id;
    }
    if (state.firstTrick) return highest(moves).id;

    if (suit) {
      const later = state.order.slice(state.trick.length + 1);
      const risk = thullaRisk(state, me, suit, later);
      const top = highestPlay(state).card.rank;
      const under = moves.filter((c) => c.rank < top);
      if (risk < 0.25) {
        // Safe to dump the biggest card. Avoid emptying the hand while winning.
        return highest(moves).id;
      }
      if (under.length) return highest(under).id;
      // Forced above the current top card: stay as low as possible so someone can overtake.
      return later.length ? lowest(moves).id : highest(moves).id;
    }

    // Leading: prefer suits nobody is likely to thulla, and low cards when risky.
    const others = state.order.filter((i) => i !== me);
    let best = null;
    for (const card of moves) {
      const risk = thullaRisk(state, me, card.suit, others);
      const unseen = unseenCount(state, me, card.suit);
      const beatenBy = unseen > 0 ? Math.min(1, (14 - card.rank) / 8) : 0;
      let score = -risk * (6 + (card.rank - 2) * 0.8 - beatenBy * 3);
      score += (1 - risk) * (card.rank - 2) * 0.5;   // shed high cards while it's safe
      score -= count(card.suit) * 0.3;               // emptying a suit lets us thulla later
      score += state.rng() * 0.2;
      if (!best || score > best.score) best = { card, score };
    }
    return best.card.id;
  }

  const api = {
    SUITS, SYMBOL, RANK_LABEL, MAX_DECKS, MIN_PLAYERS, MAX_PLAYERS, TAKE_LIMIT, label, makeDeck, newGame, legalMoves,
    play, resolve, takeTarget, takeCards, highestPlay, leadSuit, chooseCard,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Thulla = api;
})(this);
