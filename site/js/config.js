// Where the game server lives (see server/ and its README).
// On localhost the site talks to `npm run dev` in server/; anywhere else, to the deployed server.
const DEPLOYED_SERVER_URL = 'https://ultimate-triple-t-server.mderdzak.workers.dev';

const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);

export const SERVER_URL = isLocal ? 'http://localhost:8787' : DEPLOYED_SERVER_URL;
