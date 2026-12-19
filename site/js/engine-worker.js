// Runs the game engine (js/engine.js) in the background, so the page never freezes while the
// computer thinks or a game is being reviewed. js/coach.js starts it and sends it jobs:
//   { id, type: 'move', moves, level }               answers { id, move }
//   { id, type: 'position', moves, index, rounds, timeMs }   looks hard at one move of a game
//                                                            for the review; answers { id, result }
// If something goes wrong, it answers { id, error } instead.
import { chooseMove, analysePosition } from './engine.js?v=2';

self.onmessage = ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'move') {
      self.postMessage({ id, move: chooseMove(data.moves, data.level) });
    } else if (type === 'position') {
      self.postMessage({ id, result: analysePosition(data.moves, data.index, { rounds: data.rounds, timeMs: data.timeMs }) });
    }
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
