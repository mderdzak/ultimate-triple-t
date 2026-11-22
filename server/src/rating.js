// Elo ratings. Everyone starts at START_RATING.
//
// Each player's expected score comes from the gap between the two ratings: against an equal
// player it's 0.5, against someone 200 points lower it's about 0.76. After the game, each rating
// moves by K × (actual score − expected score), where a win scores 1, a draw 0.5 and a loss 0.
// So an upset moves more points than an expected result:
//   1400 loses to 1200:  1400 drops 24, 1200 gains 24
//   1200 loses to 1400:  1200 drops 8,  1400 gains 8
// What one player gains the other loses.
//
// The stakes are worked out once, when both players are in (from their ratings then), shown to
// both players during the game, and applied exactly when it ends.

export const START_RATING = 1200;
export const K_FACTOR = 32;
export const MIN_RATING = 100;

// -> { X: { win, draw, loss }, O: { win, draw, loss } }: how much each rating moves (+/-).
export function stakes(ratingX, ratingO) {
  const expectedX = 1 / (1 + 10 ** ((ratingO - ratingX) / 400));
  const x = {
    win: Math.round(K_FACTOR * (1 - expectedX)),
    draw: Math.round(K_FACTOR * (0.5 - expectedX)),
    loss: Math.round(K_FACTOR * (0 - expectedX)),
  };
  // Zero-sum: O's numbers mirror X's (X winning is O losing).
  const o = { win: -x.loss, draw: -x.draw, loss: -x.win };
  // `|| 0` turns -0 into 0.
  return { X: { win: x.win || 0, draw: x.draw || 0, loss: x.loss || 0 }, O: { win: o.win || 0, draw: o.draw || 0, loss: o.loss || 0 } };
}

// How much `role`'s rating moves, given the result ('X' | 'O' | 'draw').
export function change(stakesForGame, role, winner) {
  const s = stakesForGame[role];
  return winner === 'draw' ? s.draw : winner === role ? s.win : s.loss;
}
