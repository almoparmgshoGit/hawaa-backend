import { Injectable } from '@nestjs/common';
import type { Server } from 'socket.io';

import { randomToken } from '../common/crypto.js';

/** Rooms: one per signed-in user (her devices), and one for every admin allowed to follow complaints. */
export const userRoom = (userId: string) => `user:${userId}`;
export const COMPLAINTS_ROOM = 'admins:complaints';

/** Server → client events. Payloads carry ids only — clients reload through the usual (authorised) REST routes. */
export type TicketEvent = { id: string };
export type ComplaintEvent = { id: string; kind: 'new' | 'message' | 'status' | 'assigned' };

const TICKET_TTL_MS = 60_000;

/**
 * Live updates for support tickets (WebSocket, socket.io). Fire-and-forget: a client that misses an event still
 * sees the change on its next load / fallback poll, so nothing here is ever load-bearing.
 *
 * Dashboard tickets: the dashboard's admin token lives in an httpOnly cookie on its own domain and the admin API is
 * gated by DASHBOARD_PROXY_SECRET, so the browser can't authenticate a socket by itself. A Server Action asks
 * POST /admin/realtime/ticket (gated as usual) for a one-time ticket, valid 60 s, bound to that admin session; the
 * browser connects with it. In memory: fine for the single API instance (switch to Redis with more than one).
 */
@Injectable()
export class RealtimeService {
  private server: Server | null = null;
  private readonly tickets = new Map<string, { adminId: string; sessionId: string; exp: number }>();

  attach(server: Server) {
    this.server = server;
  }

  ticketChanged(userId: string, ticketId: string) {
    this.server?.to(userRoom(userId)).emit('ticket', { id: ticketId } satisfies TicketEvent);
  }

  complaintChanged(id: string, kind: ComplaintEvent['kind']) {
    this.server?.to(COMPLAINTS_ROOM).emit('complaint', { id, kind } satisfies ComplaintEvent);
  }

  issueAdminTicket(adminId: string, sessionId: string) {
    const now = Date.now();
    for (const [k, v] of this.tickets) if (v.exp <= now) this.tickets.delete(k);
    const ticket = randomToken();
    this.tickets.set(ticket, { adminId, sessionId, exp: now + TICKET_TTL_MS });
    return { ticket, expiresInSec: TICKET_TTL_MS / 1000 };
  }

  /** Single use: gone after the first try, valid or not. */
  consumeAdminTicket(ticket: string) {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return t && t.exp > Date.now() ? t : null;
  }
}
