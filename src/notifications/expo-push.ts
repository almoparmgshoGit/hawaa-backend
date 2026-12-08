import { Logger } from '@nestjs/common';

import { env } from '../config/env.js';

/**
 * Expo push service (https://docs.expo.dev/push-notifications/sending-notifications/). The app registers an
 * ExponentPushToken; Expo relays to FCM / APNs, so the server needs no Firebase/Apple keys — only an optional
 * EXPO_ACCESS_TOKEN when "enhanced push security" is turned on for the Expo project.
 */
const SEND_URL = 'https://exp.host/--/api/v2/push/send';
const CHUNK = 100; // Expo's per-request limit
const TIMEOUT_MS = 10_000;

export const EXPO_TOKEN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,200}\]$/;

export type PushMessage = {
  to: string;
  title: string;
  body: string;
  data: { notificationId: string; link: string | null };
};

type Ticket = { status: 'ok'; id: string } | { status: 'error'; message?: string; details?: { error?: string } };

const logger = new Logger('ExpoPush');

/**
 * Sends messages in chunks. Never throws (a push is best effort — the inbox row already exists).
 * Returns how many Expo accepted and the tokens Expo says are dead (app uninstalled / token rotated).
 */
export async function sendPush(messages: PushMessage[]): Promise<{ accepted: number; deadTokens: string[] }> {
  let accepted = 0;
  const deadTokens: string[] = [];
  for (let i = 0; i < messages.length; i += CHUNK) {
    const chunk = messages.slice(i, i + CHUNK);
    try {
      const res = await fetch(SEND_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          ...(env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${env.EXPO_ACCESS_TOKEN}` } : {}),
        },
        body: JSON.stringify(chunk.map((m) => ({ ...m, sound: 'default', channelId: 'default', priority: 'high' }))),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        logger.warn(`push request failed: HTTP ${res.status}`);
        continue;
      }
      const { data } = (await res.json()) as { data?: Ticket[] };
      data?.forEach((t, j) => {
        if (t.status === 'ok') accepted++;
        else if (t.details?.error === 'DeviceNotRegistered') deadTokens.push(chunk[j].to);
        else logger.warn(`push rejected: ${t.details?.error ?? 'unknown'}`);
      });
    } catch (e) {
      logger.warn(`push request failed: ${(e as Error).message}`);
    }
  }
  return { accepted, deadTokens };
}
