import { EventEmitter } from 'node:events';

/**
 * Tells long-lived connections in this process that a user's earlier sessions have ended.
 * Emitted only after the database change is committed.
 */
export const sessionEvents = new EventEmitter<{ revoked: [userId: string] }>();
