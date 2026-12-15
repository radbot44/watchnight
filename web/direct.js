import { mountDirect as mountRoom } from './shared/direct-room.mjs';

export * from './shared/direct-room.mjs';
export const mountDirect = options => mountRoom({ ...options, preferencePrefix: 'watchnight' });
