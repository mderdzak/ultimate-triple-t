// How the page asks the game engine (js/engine.js) for the computer's moves and for reviews of
// finished games. The engine runs in the background (js/engine-worker.js); if the browser can't
// start that, it runs on the page itself instead (a little slower, and the computer thinks for
// less time so the page doesn't freeze for long).
//
// The site's Trusted Types rule (site/_headers) only lets a page start scripts it has approved:
// the policy "utt-bot" here approves exactly one, the engine's worker.
import { chooseMove, analyseGame } from './engine.js?v=1';

const WORKER_URL = new URL('./engine-worker.js?v=1', import.meta.url).href;

let worker = null;
let workerBroken = false;
let policy = null;
let nextId = 1;
const jobs = new Map(); // id -> { type, moves, level, resolve, reject, onMove, results }

function startWorker() {
  if (worker || workerBroken) return worker;
  try {
    let url = WORKER_URL;
    if (window.trustedTypes?.createPolicy) {
      policy = policy || window.trustedTypes.createPolicy('utt-bot', {
        createScriptURL: (u) => {
          if (u !== WORKER_URL) throw new TypeError('Only the game engine may be started');
          return u;
        },
      });
      url = policy.createScriptURL(WORKER_URL);
    }
    worker = new Worker(url, { type: 'module' });
    worker.onmessage = ({ data }) => onWorkerMessage(data);
    // It didn't load (an old browser, or blocked): do everything on the page from now on,
    // including any jobs it had.
    worker.onerror = (e) => {
      e.preventDefault?.();
      workerBroken = true;
      worker = null;
      for (const [id, job] of jobs) { jobs.delete(id); runHere(job); }
    };
  } catch {
    workerBroken = true;
    worker = null;
  }
  return worker;
}

function onWorkerMessage(data) {
  const job = jobs.get(data.id);
  if (!job) return;
  if (data.error) { jobs.delete(data.id); job.reject(new Error(data.error)); return; }
  if (job.type === 'move') { jobs.delete(data.id); job.resolve(data.move); return; }
  if (data.done) { jobs.delete(data.id); job.resolve(job.results); return; }
  job.results[data.index] = data.result;
  job.onMove(data.index, data.result);
}

const pause = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// A job done on the page itself.
async function runHere(job) {
  try {
    if (job.type === 'move') {
      await pause();
      job.resolve(chooseMove(job.moves, job.level, { timeMs: 700 }));
    } else {
      await analyseGame(job.moves, {
        timeMs: 60,
        onMove: (i, r) => { job.results[i] = r; job.onMove(i, r); },
        stopped: () => job.stopped,
      });
      job.resolve(job.results);
    }
  } catch (err) {
    job.reject(err);
  }
}

function run(job) {
  const id = nextId++;
  job.id = id;
  const w = startWorker();
  if (w) {
    jobs.set(id, job);
    w.postMessage({ id, type: job.type, moves: job.moves, level: job.level });
  } else {
    runHere(job);
  }
}

// The computer's next move ({ board, cell }) after `moves`, at `level`
// ('novice' | 'intermediate' | 'expert').
export function botMove(moves, level) {
  return new Promise((resolve, reject) => {
    run({ type: 'move', moves: moves.map(({ board, cell }) => ({ board, cell })), level, resolve, reject });
  });
}

// ---------- reviews ----------

// Reviews already worked out, so opening the same game again is instant. The last few are also
// kept on this device.
const CACHE_KEY = 'utt-reviews';
const CACHE_MAX = 12;
const ENGINE_VERSION = 1; // reviews made by an older engine are worked out again
const memory = new Map();
const keyOf = (moves) => `${ENGINE_VERSION}:${moves.map(({ board, cell }) => board * 9 + cell).join('.')}`;

function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(CACHE_KEY));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

export function cachedReview(moves) {
  const key = keyOf(moves);
  if (memory.has(key)) return memory.get(key);
  const found = loadSaved().find((e) => e && e.key === key);
  if (found && Array.isArray(found.results) && found.results.length === moves.length) {
    memory.set(key, found.results);
    return found.results;
  }
  return null;
}

function saveReview(moves, results) {
  const key = keyOf(moves);
  memory.set(key, results);
  try {
    const list = loadSaved().filter((e) => e && e.key !== key);
    list.unshift({ key, results });
    localStorage.setItem(CACHE_KEY, JSON.stringify(list.slice(0, CACHE_MAX)));
  } catch {} // storage full or blocked: it's only a shortcut
}

// Review every move of a game. onMove(index, result) is called as each move is done.
// Returns { done: Promise<results>, stop() }.
export function reviewGame(moves, onMove = () => {}) {
  const list = moves.map(({ board, cell }) => ({ board, cell }));
  const cached = cachedReview(list);
  if (cached) {
    cached.forEach((r, i) => onMove(i, r));
    return { done: Promise.resolve(cached), stop() {} };
  }
  let job;
  const done = new Promise((resolve, reject) => {
    job = { type: 'analyse', moves: list, results: [], onMove, resolve, reject, stopped: false };
    run(job);
  }).then((results) => {
    if (!job.stopped && results.length === list.length) saveReview(list, results);
    return results;
  });
  return {
    done,
    stop() {
      if (job.stopped) return;
      job.stopped = true;
      if (jobs.has(job.id)) {
        jobs.delete(job.id);
        worker?.postMessage({ id: job.id, type: 'stop' });
        job.resolve(job.results);
      }
    },
  };
}
