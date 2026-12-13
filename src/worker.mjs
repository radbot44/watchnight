import { generateWord } from '../upstream/uburoom/shared/ubumfa.mjs';
export { RoomDurableObject } from './room-do.mjs';

const ROOM_RE = /^[a-z0-9]{6,16}$/;

function makeRoomCode() {
  return generateWord(6).toLowerCase();
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      const roomId = makeRoomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      await stub.fetch('https://room/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId }),
      });
      return Response.json({ roomId }, { status: 201 });
    }
    const wsMatch = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
    if (wsMatch) {
      const roomId = wsMatch[1].toLowerCase();
      if (!ROOM_RE.test(roomId)) return new Response('Invalid room code', { status: 400 });
      if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      return stub.fetch(new Request(`https://room/ws?roomId=${roomId}`, request));
    }
    return env.ASSETS.fetch(request);
  },
};
