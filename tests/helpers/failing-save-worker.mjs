import worker, { RoomDurableObject as Room } from '../../src/worker.mjs';

// The real room, except that a test can make its next save fail as storage would.
export class RoomDurableObject extends Room {
  fetch(request) {
    if (new URL(request.url).pathname !== '/fail-next-save') return super.fetch(request);
    this.failNextSave = true;
    return new Response();
  }

  async save(room) {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error('storage write failed');
    }
    return super.save(room);
  }
}

export default {
  fetch(request, env) {
    const roomId = /^\/api\/fail-next-save\/(\w+)$/.exec(new URL(request.url).pathname)?.[1];
    if (!roomId) return worker.fetch(request, env);
    return env.ROOMS.get(env.ROOMS.idFromName(roomId)).fetch('https://room/fail-next-save');
  },
};
