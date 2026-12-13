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
      for (let attempt = 0; attempt < 6; attempt++) {
        const roomId = attempt === 5
          ? (generateWord(6) + generateWord(2)).toLowerCase()
          : makeRoomCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
        const res = await stub.fetch('https://room/init', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ roomId }),
        });
        if (res.status === 409) continue;
        if (!res.ok) return new Response('Could not create room', { status: 500 });
        return Response.json({ roomId }, { status: 201 });
      }
      return new Response('Could not allocate room code', { status: 503 });
    }
    const previewMatch = /^\/api\/rooms\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && previewMatch) {
      const roomId = previewMatch[1].toLowerCase();
      if (!ROOM_RE.test(roomId)) return Response.json({ exists: false }, { status: 404 });
      const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
      return stub.fetch(`https://room/preview?roomId=${roomId}`);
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
