// Runs the game engine (js/engine.js) in the background, so the page never freezes while the
// computer thinks or a game is being reviewed. js/coach.js starts it and sends it jobs:
//   { id, type: 'move', moves, level }   answers { id, move }
//   { id, type: 'analyse', moves }       answers { id, index, result } for each move as it's
//                                        done, then { id, done: true }
//   { id, type: 'stop' }                 stops that review
import { chooseMove, analyseGame } from './engine.js?v=1';

const stopped = new Set();

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'stop') { stopped.add(id); return; }
    if (type === 'move') {
      self.postMessage({ id, move: chooseMove(data.moves, data.level) });
      return;
    }
    if (type === 'analyse') {
      await analyseGame(data.moves, {
        onMove: (index, result) => self.postMessage({ id, index, result }),
        stopped: () => stopped.has(id),
      });
      stopped.delete(id);
      self.postMessage({ id, done: true });
    }
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
