export { RoomDurableObject } from './room-do.mjs';

const CODE_CHARS = '23456789abcdefghijkmnpqrstuvwxyz';
const ROOM_RE = new RegExp(`^[${CODE_CHARS}]{6,16}$`);

function makeRoomCode() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += CODE_CHARS[b % CODE_CHARS.length];
  return out;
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
