import { Logger } from '@nestjs/common';
import { type OnGatewayConnection, type OnGatewayInit, WebSocketGateway } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';

import { TokensService } from '../auth/tokens.service.js';
import { effectivePermissions } from '../common/admin-permissions.js';
import { env } from '../config/env.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { COMPLAINTS_ROOM, RealtimeService, userRoom } from './realtime.service.js';

/** Same path prefix as the REST API, so the existing reverse-proxy location covers it. */
export const REALTIME_PATH = '/api/v1/realtime';

/**
 * Re-authenticate at least this often: the connection is dropped and the client reconnects with a fresh token
 * (app) or a new ticket (dashboard) — so a logout, a revoked session, a blocked account or a removed permission
 * stops live updates within this window, like the access-token lifetime does for REST.
 */
const REAUTH_MS = 15 * 60_000;

/**
 * WebSocket endpoint for live support tickets. Clients only listen — no client → server events are handled.
 * - App: { auth: { token } } = her access token → checked like the REST guard (signature, session in the DB, account
 *   active) → joins her own room only.
 * - Dashboard: { auth: { ticket } } from POST /admin/realtime/ticket → admin session still valid and COMPLAINTS
 *   permission (from the DB) → joins the complaints room.
 * Anything else is disconnected right away. WebSocket transport only (no long-polling), small frames.
 */
@WebSocketGateway({
  path: REALTIME_PATH,
  transports: ['websocket'],
  serveClient: false,
  maxHttpBufferSize: 4_096,
  // Browsers send Origin: only the dashboard's origins may connect. The app sends none.
  allowRequest: (req, cb) => {
    const origin = req.headers.origin;
    cb(null, !origin || env.CORS_ORIGINS.includes(origin));
  },
})
export class RealtimeGateway implements OnGatewayInit, OnGatewayConnection {
  private readonly log = new Logger('Realtime');

  constructor(
    private readonly realtime: RealtimeService,
    private readonly tokens: TokensService,
    private readonly prisma: PrismaService,
  ) {}

  afterInit(server: Server) {
    this.realtime.attach(server);
  }

  async handleConnection(socket: Socket) {
    try {
      const room = await this.authenticate(socket.handshake.auth as Record<string, unknown>);
      if (!room) return void socket.disconnect(true);
      await socket.join(room);
      const timer = setTimeout(() => socket.disconnect(true), REAUTH_MS);
      socket.once('disconnect', () => clearTimeout(timer));
    } catch (e) {
      this.log.warn(`connection refused: ${(e as Error).message}`);
      socket.disconnect(true);
    }
  }

  /** The room this connection may listen to, or null. */
  private async authenticate(auth: Record<string, unknown>): Promise<string | null> {
    const now = new Date();
    if (typeof auth.token === 'string') {
      const claims = await this.tokens.verifyAccess('user', auth.token);
      if (!claims) return null;
      const session = await this.prisma.session.findUnique({
        where: { id: claims.sessionId },
        select: { kind: true, revokedAt: true, expiresAt: true, user: { select: { id: true, status: true } } },
      });
      if (!session || session.kind !== 'USER' || session.revokedAt || session.expiresAt <= now) return null;
      if (!session.user || session.user.id !== claims.subject || session.user.status !== 'ACTIVE') return null;
      return userRoom(session.user.id);
    }

    if (typeof auth.ticket === 'string' && auth.ticket.length <= 64) {
      const t = this.realtime.consumeAdminTicket(auth.ticket);
      if (!t) return null;
      const session = await this.prisma.session.findUnique({
        where: { id: t.sessionId },
        select: {
          kind: true,
          revokedAt: true,
          expiresAt: true,
          admin: { select: { id: true, status: true, role: { select: { permissions: true, locked: true } } } },
        },
      });
      if (!session || session.kind !== 'ADMIN' || session.revokedAt || session.expiresAt <= now) return null;
      const admin = session.admin;
      if (!admin || admin.id !== t.adminId || admin.status !== 'ACTIVE') return null;
      if (!effectivePermissions(admin.role).includes('COMPLAINTS')) return null;
      return COMPLAINTS_ROOM;
    }
    return null;
  }
}
