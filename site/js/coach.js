// How the page asks the game engine (js/engine.js) for the computer's moves and for reviews of
// finished games. The engine runs in the background (js/engine-worker.js), so the page never
// freezes:
//   - the computer's moves come from a worker of their own, so it never waits for a review;
//   - a review is shared out between up to three workers (fewer on devices with fewer cores),
//     each looking hard at a different move of the game at the same time.
// If the browser can't start workers, everything runs on the page itself instead (a little
// slower, with less thinking time so the page doesn't freeze for long).
//
// The site's Trusted Types rule (site/_headers) only lets a page start scripts it has approved:
// the policy "utt-bot" here approves exactly one, the engine's worker.
import { chooseMove, analysePosition } from './engine.js?v=2';

const WORKER_URL = new URL('./engine-worker.js?v=2', import.meta.url).href;
// How hard to look at each move of a review: how many quick games to play out from it, and the
// most time to take (on a slow device it stops there, with fewer games played).
const REVIEW = { rounds: 70000, timeMs: 1200 };      // in a worker
const REVIEW_HERE = { rounds: 25000, timeMs: 300 };  // on the page itself (it mustn't freeze it for long)
const POOL = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));

let workersBroken = false;
let policy = null;
let nextId = 1;
let botWorker = null;
const reviewWorkers = []; // { worker, busy: job or null }
const pending = new Map(); // id -> { onDone(data), onFail(broken) }

function makeWorker() {
  if (workersBroken) return null;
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
    const w = new Worker(url, { type: 'module' });
    w.onmessage = ({ data }) => {
      const p = pending.get(data.id);
      if (!p) return;
      pending.delete(data.id);
      if (data.error) p.onFail(false); else p.onDone(data);
    };
    // It didn't load (an old browser, or blocked): do everything on the page from now on,
    // including anything the workers were doing.
    w.onerror = (e) => {
      e.preventDefault?.();
      giveUpOnWorkers();
    };
    return w;
  } catch {
    workersBroken = true;
    return null;
  }
}

function giveUpOnWorkers() {
  if (workersBroken) return;
  workersBroken = true;
  botWorker?.terminate();
  botWorker = null;
  for (const r of reviewWorkers) r.worker.terminate();
  reviewWorkers.length = 0;
  const waiting = [...pending.values()];
  pending.clear();
  for (const p of waiting) p.onFail(true);
}

// Send one job to a worker; onDone(data) with its answer, onFail(broken) if it couldn't be done
// there: broken is true if the workers stopped working altogether, false if the job went wrong.
function ask(worker, message, onDone, onFail) {
  const id = nextId++;
  pending.set(id, { onDone, onFail });
  worker.postMessage({ id, ...message });
  return id;
}

const pause = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const plain = (moves) => moves.map(({ board, cell }) => ({ board, cell }));

// The computer's next move ({ board, cell }) after `moves`, at `level`
// ('novice' | 'intermediate' | 'expert').
export function botMove(moves, level) {
  const list = plain(moves);
  const here = async () => { await pause(); return chooseMove(list, level, { timeMs: 700 }); };
  if (!botWorker && !workersBroken) botWorker = makeWorker();
  if (!botWorker) return here();
  return new Promise((resolve) => {
    ask(botWorker, { type: 'move', moves: list, level }, (d) => resolve(d.move), () => resolve(here()));
  });
}

// ---------- reviews ----------

// Reviews already worked out, so opening the same game again is instant. The last few are also
// kept on this device. Reviews made by an older engine (a lower ENGINE_VERSION) are worked out
// again.
const CACHE_KEY = 'utt-reviews';
const CACHE_MAX = 10;
const ENGINE_VERSION = 3;
const memory = new Map();
const keyOf = (moves) => `${ENGINE_VERSION}:${moves.map(({ board, cell }) => board * 9 + cell).join('.')}`;

function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(CACHE_KEY));
    return Array.isArray(list) ? list.filter((e) => e && typeof e.key === 'string' && e.key.startsWith(`${ENGINE_VERSION}:`)) : [];
  } catch { return []; }
}

export function cachedReview(moves) {
  const key = keyOf(moves);
  if (memory.has(key)) return memory.get(key);
  const found = loadSaved().find((e) => e.key === key);
  if (found && Array.isArray(found.results) && found.results.length === moves.length && found.results.every(Boolean)) {
    memory.set(key, found.results);
    return found.results;
  }
  return null;
}

function saveReview(moves, results) {
  const key = keyOf(moves);
  memory.set(key, results);
  let list;
  try { list = loadSaved().filter((e) => e.key !== key); } catch { return; }
  list.unshift({ key, results });
  // If the device's storage is nearly full, keep fewer.
  for (let n = Math.min(CACHE_MAX, list.length); n > 0; n--) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(list.slice(0, n))); return; } catch {}
  }
}

// The review jobs waiting for a worker, oldest first. Each: { moves, queue: [indexes], results,
// seen (indexes done), left, onMove, finish, stopped }.
const jobs = [];

function reviewWorker(i) {
  while (reviewWorkers.length <= i) {
    const w = makeWorker();
    if (!w) return null;
    reviewWorkers.push({ worker: w, busy: false });
  }
  return reviewWorkers[i];
}

// Give every idle worker the next move to look at.
function pump() {
  if (workersBroken) { jobs.forEach(runHere); jobs.length = 0; return; }
  for (let i = 0; i < POOL; i++) {
    const job = jobs.find((j) => !j.stopped && j.queue.length);
    if (!job) return;
    const slot = reviewWorker(i);
    if (!slot) { pump(); return; }
    if (slot.busy) continue;
    const index = job.queue.shift();
    slot.busy = true;
    ask(slot.worker, { type: 'position', moves: job.moves, index, ...REVIEW }, (d) => {
      slot.busy = false;
      if (!job.stopped) record(job, index, d.result);
      pump();
    }, (broken) => {
      slot.busy = false;
      // The workers broke: look at this move again on the page. The move itself went wrong:
      // leave it out rather than trying again forever.
      if (!job.stopped) {
        if (broken) { job.queue.unshift(index); if (!jobs.includes(job)) jobs.push(job); } else record(job, index, null);
      }
      pump();
    });
  }
}

function record(job, index, result) {
  if (job.seen.has(index)) return;
  job.seen.add(index);
  job.results[index] = result || null;
  job.left--;
  job.onMove(index, result);
  if (job.left <= 0) {
    const i = jobs.indexOf(job);
    if (i >= 0) jobs.splice(i, 1);
    job.finish(job.results);
  }
}

// A review done on the page itself, one move after another.
async function runHere(job) {
  while (job.queue.length && !job.stopped) {
    const index = job.queue.shift();
    await pause();
    if (job.stopped) return;
    let result = null;
    try { result = analysePosition(job.moves, index, REVIEW_HERE); } catch {}
    record(job, index, result);
  }
}

// Review every move of a game. onMove(index, result) is called as each move is done (not always
// in order). Returns { done: Promise<results>, stop() }.
export function reviewGame(moves, onMove = () => {}) {
  const list = plain(moves);
  const cached = cachedReview(list);
  if (cached) {
    cached.forEach((r, i) => onMove(i, r));
    return { done: Promise.resolve(cached), stop() {} };
  }
  const job = { moves: list, queue: list.map((_, i) => i), results: [], seen: new Set(), left: list.length, onMove, stopped: false };
  const done = new Promise((resolve) => { job.finish = resolve; });
  done.then((results) => { if (!job.stopped && results.every(Boolean)) saveReview(list, results); });
  if (!list.length) job.finish([]);
  else { jobs.push(job); pump(); }
  return {
    done,
    stop() {
      if (job.stopped) return;
      job.stopped = true;
      const i = jobs.indexOf(job);
      if (i >= 0) jobs.splice(i, 1);
      job.finish(job.results);
    },
  };
}
