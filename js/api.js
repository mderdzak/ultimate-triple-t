// Calls to the relay worker, which reads/writes the game folder on GitHub.
import { RELAY_URL } from './config.js?v=7';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  if (RELAY_URL.includes('YOUR-SUBDOMAIN')) {
    throw new ApiError(0, 'The game server is not set up yet: add the worker URL to js/config.js');
  }
  let res;
  try {
    res = await fetch(RELAY_URL + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError(0, "Can't reach the game server. Check your connection.");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || `Request failed (${res.status})`);
  return data;
}

// { a: 1, b: '', c: undefined } -> '?a=1' (empty values left out; '' if none are left)
function query(params) {
  const parts = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

// options: { open, side: 'X' | 'O' | 'random', watchable }
export const createGame = (hostName, guestName, options = {}) => request('POST', '/games', { hostName, guestName, ...options });
// `tag` is the `v` from the previous reply: if nothing changed, the reply is just { unchanged: true }.
// `count`: also ask how many people are watching (the reply then has `spectators`).
export const getGame = (code, tag, count) => request('GET', `/games/${code}${query({ v: tag, count: count ? 1 : '' })}`);
export const sendChat = (code, token, text) => request('POST', `/games/${code}/chat`, { token, text });
export const joinGame = (code, name) => request('POST', `/games/${code}/join`, { name });
// Spectators: the board without the chat. Passing `viewer` (this page's random id) also checks in
// as watching, and the reply then has `spectators`.
export const watchGame = (code, tag, viewer) => request('GET', `/games/${code}${query({ watch: 1, v: tag, viewer })}`);
// A spectator went back to the lobby. keepalive lets it finish even if the page is closing.
export const stopWatching = (code, viewer) => fetch(`${RELAY_URL}/games/${code}/unwatch`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ viewer }),
  keepalive: true,
}).catch(() => {});
export const stillHere = (code, token) => request('POST', `/games/${code}/here`, { token });
export const getLobby = () => request('GET', '/lobby');
export const sendMove = (code, token, board, cell) => request('POST', `/games/${code}/move`, { token, board, cell });
export const deleteGame = (code, token) => request('DELETE', `/games/${code}`, { token });
