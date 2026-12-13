import { endingState } from '../upstream/uburoom/shared/queue-rules.mjs';

// Entries are immutable. Only queue events need writable copies of the two lists.
// The shared coordinator persists a successful draft before committing and broadcasting.
export const queueExtension = {
  roomKeys: ['queue', 'history', 'queueRevision', 'autoplay', 'ending', 'lastEndedVersion'],
  events: {
    queueChange(room, { edit }, ctx) {
      const revision = room.revision;
      room.queue = room.queue.slice();
      room.history = room.history.slice();
      edit(room);
      if (room.revision !== revision) ctx.persist('queue');
    },
  },
};

export function restoreQueue(saved, queue, history) {
  // After a restart nobody has seen a live countdown. Require a manual start.
  const ending = saved.ending?.countdown
    ? { state: endingState({ next: saved.ending.next }), completed: saved.ending.completed, next: saved.ending.next }
    : saved.ending || null;
  return {
    queue: queue ?? saved.queue ?? [],
    history: history ?? saved.history ?? [],
    queueRevision: saved.queueRevision ?? 0,
    autoplay: saved.autoplay ?? true,
    ending,
    lastEndedVersion: null,
  };
}

export function queueWrite(room, live) {
  const changes = {};
  for (const key of ['queue', 'history']) {
    const before = live[key], after = room[key];
    if (before !== after && (before.length !== after.length || after.some((entry, i) => entry !== before[i]))) {
      changes[key] = after;
    }
  }
  return changes;
}
