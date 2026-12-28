import { Server as HttpServer } from 'http';
import { Server as SocketIOServer, Socket } from 'socket.io';
import logger from '@/utils/logger.js';
import { DatabaseManager } from '@/infra/database/database.manager.js';
import { sessionEvents } from '@/infra/security/session-events.js';
import { TokenManager } from '@/infra/security/token.manager.js';
import { ServerEvents, ClientEvents, SocketMetadata, NotificationPayload } from '@/types/socket.js';
import {
  ERROR_CODES,
  type SubscribeChannelPayload,
  type PublishEventPayload,
  type SocketMessage,
  type SocketMessageMeta,
  type SubscribeResponse,
  type UnsubscribeChannelPayload,
  type PresenceMember,
  type PresenceMemberEvent,
} from '@insforge/shared-schemas';
import { NEXT_ACTIONS } from '../../utils/next-actions.js';
import { AppError } from '@/utils/errors.js';
import { RealtimeAuthService } from '@/services/realtime/realtime-auth.service.js';
import { RealtimeMessageService } from '@/services/realtime/realtime-message.service.js';
import { RealtimePresenceService } from '@/services/realtime/realtime-presence.service.js';
import { SecretService } from '@/services/secrets/secret.service.js';

const tokenManager = TokenManager.getInstance();
const secretService = SecretService.getInstance();
const presenceService = RealtimePresenceService.getInstance();

const ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * SocketManager - Industrial-grade Socket.IO implementation
 * Infrastructure layer for real-time WebSocket communication
 */
export class SocketManager {
  private static instance: SocketManager;
  private io: SocketIOServer | null = null;
  private socketMetadata: Map<string, SocketMetadata> = new Map();

  private constructor() {}

  /**
   * Singleton pattern for global socket manager access
   */
  static getInstance(): SocketManager {
    if (!SocketManager.instance) {
      SocketManager.instance = new SocketManager();
    }
    return SocketManager.instance;
  }

  /**
   * Initialize Socket.IO server
   */
  initialize(server: HttpServer): void {
    this.io = new SocketIOServer(server, {
      cors: {
        origin: true,
        credentials: true,
      },
    });

    this.setupConnectionHandlers();
    this.setupMiddleware();
    sessionEvents.on('revoked', this.disconnectUser);

    logger.info('Socket.IO server initialized');
  }

  /**
   * Setup authentication and validation middleware
   */
  private setupMiddleware(): void {
    if (!this.io) {
      return;
    }

    // Authentication middleware
    this.io.use(async (socket, next) => {
      try {
        const token = socket.handshake.auth.token;
        const apiKey = socket.handshake.auth.apiKey;

        // Try API key authentication first
        if (apiKey) {
          const isValid = await secretService.verifyApiKey(apiKey);
          if (isValid) {
            socket.data.user = {
              id: 'api-key',
              role: 'project_admin',
            };
            socket.data.presenceType = 'anonymous';
            logger.debug('Socket authenticated via API key');
            return next();
          }
          // If API key provided but invalid, reject
          throw new AppError(
            'Invalid API key',
            401,
            ERROR_CODES.AUTH_INVALID_API_KEY,
            NEXT_ACTIONS.CHECK_API_KEY
          );
        }

        // Opaque anon key authentication: like REST, the anon key travels in
        // the single `token` credential slot; signed-in clients replace it
        // with their user JWT. A failed verification rejects — it never
        // falls through to the JWT path.
        if (typeof token === 'string' && token.startsWith('anon_')) {
          const isValid = await secretService.verifyAnonKey(token);
          if (isValid) {
            // Sentinel subject only — presence falls back to the socket id
            socket.data.user = {
              id: 'anonymous',
              role: 'anon',
            };
            socket.data.presenceType = 'anonymous';
            logger.debug('Socket authenticated via anon key');
            return next();
          }
          // If anon key provided but invalid, reject — never downgrade
          throw new AppError(
            'Invalid anon key',
            401,
            ERROR_CODES.AUTH_INVALID_CREDENTIALS,
            NEXT_ACTIONS.CHECK_TOKEN
          );
        }

        // Fall back to JWT token authentication
        if (!token) {
          throw new AppError(
            'No authentication provided',
            401,
            ERROR_CODES.AUTH_INVALID_CREDENTIALS,
            NEXT_ACTIONS.CHECK_TOKEN
          );
        }

        const payload = tokenManager.verifyToken(token);
        if (!payload.role) {
          throw new AppError(
            'Invalid token: missing role',
            401,
            ERROR_CODES.AUTH_INVALID_CREDENTIALS,
            NEXT_ACTIONS.CHECK_TOKEN
          );
        }
        socket.data.user = {
          id: payload.sub,
          email: payload.email,
          role: payload.role,
        };
        socket.data.presenceType = 'user';
        socket.data.sessionVersion = payload.sessionVersion;

        next();
      } catch (error) {
        if (error instanceof AppError) {
          next(error);
        } else {
          next(
            new AppError(
              'Invalid authentication',
              401,
              ERROR_CODES.AUTH_INVALID_CREDENTIALS,
              NEXT_ACTIONS.CHECK_TOKEN
            )
          );
        }
      }
    });
  }

  /**
   * Setup main connection handlers
   */
  private setupConnectionHandlers(): void {
    if (!this.io) {
      return;
    }

    this.io.on('connection', (socket: Socket) => {
      this.onSocketConnect(socket);
      // After registration, so that a session ending right now is caught here or by
      // disconnectUser
      void this.disconnectIfSessionEnded(socket);

      // Setup event listeners
      this.setupClientEventHandlers(socket);

      // Handle disconnection
      socket.on('disconnect', (reason) => {
        this.onSocketDisconnect(socket, reason);
      });

      // Handle errors
      socket.on('error', (error: Error) => {
        this.onSocketError(socket, error);
      });
    });
  }

  /**
   * Handle new socket connection (includes reconnections)
   */
  private onSocketConnect(socket: Socket): void {
    // Initialize socket metadata
    const metadata: SocketMetadata = {
      userId: socket.data.user?.id,
      role: socket.data.user?.role,
      connectedAt: new Date(),
      lastActivity: new Date(),
      subscriptions: new Set(),
    };

    this.socketMetadata.set(socket.id, metadata);

    logger.info('Socket client connected', {
      socketId: socket.id,
      userId: metadata.userId,
      role: metadata.role,
    });
  }

  /**
   * A connection outlives the access token that opened it, so check the token's session here.
   * Third-party tokens have no version and no session of ours to check. Ours had none before
   * migration 068 either, and count as 0. The upgrade restarts this process, so those are only
   * around until an access token issued before the start has expired.
   */
  private async disconnectIfSessionEnded(socket: Socket): Promise<void> {
    const { user, sessionVersion } = socket.data;
    const mayPredateVersions =
      process.uptime() < ACCESS_TOKEN_LIFETIME_SECONDS && UUID_PATTERN.test(user?.id ?? '');
    if (sessionVersion === undefined && !mayPredateVersions) {
      return;
    }
    try {
      const result = await DatabaseManager.getInstance()
        .getPool()
        .query('SELECT session_version FROM auth.users WHERE id = $1', [user.id]);
      const current: number | undefined = result.rows[0]?.session_version;
      const isThirdParty = sessionVersion === undefined && current === undefined;
      if (isThirdParty || current === (sessionVersion ?? 0)) {
        return;
      }
      logger.info('Disconnecting socket of an ended session', { socketId: socket.id });
    } catch (error) {
      logger.error('Could not check the session of a socket', { socketId: socket.id, error });
    }
    socket.disconnect(true);
  }

  /**
   * Close all connections of a user whose earlier sessions have ended
   */
  private disconnectUser = (userId: string): void => {
    for (const [socketId, metadata] of [...this.socketMetadata]) {
      if (metadata.userId === userId) {
        this.io?.sockets.sockets.get(socketId)?.disconnect(true);
      }
    }
  };

  /**
   * Handle socket disconnection
   */
  private onSocketDisconnect(socket: Socket, reason: string): void {
    const metadata = this.socketMetadata.get(socket.id);

    logger.info('Socket client disconnected', {
      socketId: socket.id,
      userId: metadata?.userId,
      reason,
      connectionDuration: metadata ? Date.now() - metadata.connectedAt.getTime() : 0,
    });

    // Presence: if this was the final socket for any logical member, notify remaining subscribers.
    for (const result of presenceService.removeSocketFromAllRooms(socket.id)) {
      const channel = result.roomName.replace(/^realtime:/, '');
      this.emitPresenceMemberEvent(
        ServerEvents.PRESENCE_LEAVE,
        this.io,
        result.roomName,
        channel,
        result.member
      );
    }

    // Cleanup
    this.socketMetadata.delete(socket.id);
  }

  /**
   * Handle socket errors
   */
  private onSocketError(socket: Socket, error: Error): void {
    logger.error('Socket error occurred', {
      socketId: socket.id,
      error: error.message,
      stack: error.stack,
    });

    // DO NOT clean up metadata here - the socket might recover
    // The 'disconnect' event will handle cleanup when/if the socket actually disconnects
  }

  /**
   * Setup handlers for client events
   */
  private setupClientEventHandlers(socket: Socket): void {
    // Handle realtime channel subscribe with ack callback
    socket.on(
      ClientEvents.REALTIME_SUBSCRIBE,
      (payload: SubscribeChannelPayload, ack: (response: SubscribeResponse) => void) => {
        void this.handleRealtimeSubscribe(socket, payload, ack);
      }
    );

    // Handle realtime channel unsubscribe (fire-and-forget, no ack needed)
    socket.on(ClientEvents.REALTIME_UNSUBSCRIBE, (payload: UnsubscribeChannelPayload) => {
      this.handleRealtimeUnsubscribe(socket, payload);
    });

    // Handle realtime publish (client-initiated messages)
    socket.on(ClientEvents.REALTIME_PUBLISH, (payload: PublishEventPayload) => {
      void this.handleRealtimePublish(socket, payload);
    });

    // Update last activity on any event
    socket.onAny(() => {
      const metadata = this.socketMetadata.get(socket.id);
      if (metadata) {
        metadata.lastActivity = new Date();
      }
    });
  }

  /**
   * Handle realtime channel subscribe request
   */
  private async handleRealtimeSubscribe(
    socket: Socket,
    payload: SubscribeChannelPayload,
    ack?: (response: SubscribeResponse) => void
  ): Promise<void> {
    const authService = RealtimeAuthService.getInstance();
    const { channel } = payload;
    const userId = socket.data.user?.id;

    try {
      // Check subscribe permission via RLS SELECT policy
      const canSubscribe = await authService.checkSubscribePermission(channel, socket.data.user);

      if (!canSubscribe) {
        ack?.({
          ok: false,
          channel,
          error: {
            code: ERROR_CODES.REALTIME_UNAUTHORIZED,
            message: 'Not authorized to subscribe to this channel',
          },
        });
        return;
      }

      const roomName = `realtime:${channel}`;
      await socket.join(roomName);

      const metadata = this.socketMetadata.get(socket.id);
      if (metadata) {
        metadata.subscriptions.add(roomName);
      }

      const presence =
        socket.data.presenceType === 'user' && userId
          ? presenceService.trackMember(roomName, socket.id, {
              type: 'user',
              presenceId: userId,
              joinedAt: new Date().toISOString(),
            })
          : presenceService.trackMember(roomName, socket.id, {
              type: 'anonymous',
              presenceId: socket.id,
              joinedAt: new Date().toISOString(),
            });

      ack?.({
        ok: true,
        channel,
        presence: presence.presence,
      });

      if (presence.joinedMember) {
        this.emitPresenceMemberEvent(
          ServerEvents.PRESENCE_JOIN,
          socket,
          roomName,
          channel,
          presence.joinedMember
        );
      }

      logger.debug('Socket subscribed to realtime channel', {
        socketId: socket.id,
        channel,
        presenceCount: presence.presence.members.length,
      });
    } catch (error) {
      logger.error('Error handling realtime subscribe', { error, channel });
      ack?.({
        ok: false,
        channel,
        error: { code: ERROR_CODES.INTERNAL_ERROR, message: 'Failed to subscribe to channel' },
      });
    }
  }

  /**
   * Handle realtime channel unsubscribe request (fire-and-forget)
   */
  private handleRealtimeUnsubscribe(socket: Socket, payload: UnsubscribeChannelPayload): void {
    const { channel } = payload;
    const roomName = `realtime:${channel}`;

    const leavingMember = presenceService.removeSocketFromRoom(roomName, socket.id);
    if (leavingMember) {
      this.emitPresenceMemberEvent(
        ServerEvents.PRESENCE_LEAVE,
        socket,
        roomName,
        channel,
        leavingMember
      );
    }

    void socket.leave(roomName);

    const metadata = this.socketMetadata.get(socket.id);
    if (metadata) {
      metadata.subscriptions.delete(roomName);
    }

    logger.debug('Socket unsubscribed from realtime channel', { socketId: socket.id, channel });
  }

  /**
   * Handle realtime publish request (client-initiated message)
   * Inserts message to DB - trigger handles pg_notify, broadcast, and stats update.
   */
  private async handleRealtimePublish(socket: Socket, payload: PublishEventPayload): Promise<void> {
    const { channel, event, payload: eventPayload } = payload;

    // Check if client has subscribed to this channel
    const roomName = `realtime:${channel}`;
    const metadata = this.socketMetadata.get(socket.id);
    if (!metadata?.subscriptions.has(roomName)) {
      socket.emit(ServerEvents.REALTIME_ERROR, {
        channel,
        code: ERROR_CODES.REALTIME_NOT_SUBSCRIBED,
        message: 'Must subscribe to channel before publishing messages',
      });
      return;
    }

    try {
      // Insert message directly - trigger will handle pg_notify and broadcasting
      const messageService = RealtimeMessageService.getInstance();
      const result = await messageService.insertMessage(
        channel,
        event,
        eventPayload,
        socket.data.user
      );

      if (!result) {
        socket.emit(ServerEvents.REALTIME_ERROR, {
          channel,
          code: ERROR_CODES.REALTIME_UNAUTHORIZED,
          message: 'Not authorized to publish to this channel',
        });
        return;
      }

      logger.debug('Client message inserted', {
        socketId: socket.id,
        channel,
        event,
      });
    } catch (error) {
      logger.error('Error handling realtime publish', { error, channel });
      socket.emit(ServerEvents.REALTIME_ERROR, {
        channel,
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Failed to publish message',
      });
    }
  }

  /**
   * Build a SocketMessage with meta and payload
   */
  private buildSocketMessage<T extends object>(
    payload: T,
    meta: Omit<SocketMessageMeta, 'messageId' | 'timestamp'> & { messageId?: string }
  ): SocketMessage & T {
    return {
      ...payload,
      meta: {
        ...meta,
        messageId: meta.messageId || this.generateMessageId(),
        timestamp: new Date().toISOString(),
      },
    } as SocketMessage & T;
  }

  /**
   * Emit message to specific socket
   */
  emitToSocket<T extends object>(
    socket: Socket,
    event: string,
    payload: T,
    senderType: 'system' | 'user' = 'system',
    senderId?: string,
    messageId?: string
  ): void {
    const message = this.buildSocketMessage(payload, {
      channel: socket.id,
      senderType,
      senderId,
      messageId,
    });
    socket.emit(event, message);
  }

  /**
   * Broadcast to all connected clients
   */
  broadcastToAll<T extends object>(
    event: string,
    payload: T,
    senderType: 'system' | 'user' = 'system',
    senderId?: string,
    messageId?: string
  ): void {
    if (!this.io) {
      logger.warn('Socket.IO server not initialized');
      return;
    }

    const message = this.buildSocketMessage(payload, { senderType, senderId, messageId });
    this.io.emit(event, message);

    logger.info('Broadcasted message to all clients', {
      event,
      clientsCount: this.getConnectionCount(),
    });
  }

  /**
   * Broadcast to specific room
   */
  broadcastToRoom<T extends object>(
    room: string,
    event: string,
    payload: T,
    senderType: 'system' | 'user',
    senderId?: string,
    messageId?: string
  ): void {
    if (!this.io) {
      logger.warn('Socket.IO server not initialized');
      return;
    }

    const message = this.buildSocketMessage(payload, {
      channel: room,
      senderType,
      senderId,
      messageId,
    });
    this.io.to(room).emit(event, message);

    logger.debug('Broadcasted message to room', { event, room });
  }

  /**
   * Get the number of sockets in a room
   */
  getRoomSize(room: string): number {
    if (!this.io) {
      return 0;
    }
    return this.io.sockets.adapter.rooms.get(room)?.size || 0;
  }

  /**
   * Generate unique message ID
   */
  private generateMessageId(): string {
    return crypto.randomUUID();
  }

  /**
   * Get current connection count
   */
  getConnectionCount(): number {
    return this.socketMetadata.size;
  }

  /**
   * Get connection statistics
   */
  getConnectionStats(): {
    total: number;
    authenticated: number;
    averageConnectionTime: number;
  } {
    const connections = Array.from(this.socketMetadata.values());
    const authenticated = connections.filter((m) => m.userId).length;
    const avgTime =
      connections.reduce((acc, m) => {
        return acc + (Date.now() - m.connectedAt.getTime());
      }, 0) / (connections.length || 1);

    return {
      total: connections.length,
      authenticated,
      averageConnectionTime: avgTime,
    };
  }

  /**
   * Clean up inactive connections (can be called periodically)
   */
  cleanupInactiveConnections(maxInactivityMs: number = 300000): void {
    const now = Date.now();

    this.socketMetadata.forEach((metadata, socketId) => {
      const inactivityTime = now - metadata.lastActivity.getTime();

      if (inactivityTime > maxInactivityMs) {
        const socket = this.io?.sockets.sockets.get(socketId);
        if (socket) {
          logger.info('Disconnecting inactive socket', {
            socketId,
            inactivityTime,
          });
          socket.disconnect(true);
        }
      }
    });
  }

  /**
   * Emit a presence event to everyone else subscribed to the room.
   */
  private emitPresenceMemberEvent(
    event: ServerEvents.PRESENCE_JOIN | ServerEvents.PRESENCE_LEAVE,
    emitter: Socket | SocketIOServer | null,
    roomName: string,
    channel: string,
    member: PresenceMember
  ): void {
    if (!emitter) {
      return;
    }

    const message: PresenceMemberEvent = this.buildSocketMessage(
      { member },
      {
        channel,
        senderType: 'system',
      }
    );
    emitter.to(roomName).emit(event, message);
  }

  /**
   * Gracefully close the Socket.IO server
   */
  close(): void {
    sessionEvents.off('revoked', this.disconnectUser);
    if (this.io) {
      // Notify all clients about server shutdown
      this.broadcastToAll(ServerEvents.NOTIFICATION, {
        level: 'warning',
        title: 'Server Shutdown',
        message: 'Server is shutting down',
      } as NotificationPayload);

      // Close all connections
      void this.io.close();
      logger.info('Socket.IO server closed');
    }

    // Clear metadata
    this.socketMetadata.clear();
    presenceService.clear();
  }
}

// Export singleton instance for convenience
export const socketService = SocketManager.getInstance();
