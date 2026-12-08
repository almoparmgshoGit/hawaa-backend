import { Injectable } from '@nestjs/common';

const BASE_URL = 'https://api.taqnyat.sa';
const TIMEOUT_MS = 10_000;

export type TaqnyatCredentials = { apiKey: string; sender: string; templateName: string | null };

/** Taqnyat refused the request or could not be reached. errorCode is Taqnyat's own (102 = server IP not authorized…). */
export class TaqnyatError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'TaqnyatError';
  }
}

type Body = Record<string, unknown>;

/**
 * Taqnyat (https://dev.taqnyat.sa/en/doc/sms/) only DELIVERS the message — unlike Authentica it has no verify API,
 * so this server makes the code, keeps its hash and checks it (same as the console mode).
 *  - The Bearer token travels only in the Authorization header, to this fixed host; redirects are never followed.
 *  - Errors carry Taqnyat's short message and errorCode only: never the phone number, code or key.
 *  - The account's IP whitelist must include this server's outbound IP (Taqnyat error 102 otherwise).
 */
@Injectable()
export class TaqnyatClient {
  /** phoneE164 like +9665XXXXXXXX → Taqnyat wants 9665XXXXXXXX (no + or 00). */
  async send(credentials: TaqnyatCredentials, phoneE164: string, code: string, text: string): Promise<void> {
    const recipient = phoneE164.replace(/^\+/, '');
    const payload = credentials.templateName
      ? { recipients: [recipient], sender: credentials.sender, templateName: credentials.templateName, variables: { code } }
      : { recipients: [recipient], sender: credentials.sender, body: text };
    const { status, body } = await this.request(credentials.apiKey, 'POST', '/v1/messages', payload);
    if (status < 200 || status >= 300) throw failure('send', status, body);
  }

  /**
   * Remaining balance (SAR). Sends nothing. Not a key check: this endpoint answers a bad token with HTTP 200 and its
   * own error shape ({ResponseStatus:'fail', Error:{…}}) — use senders() for that.
   */
  async balance(apiKey: string): Promise<number> {
    const { status, body } = await this.request(apiKey, 'GET', '/account/balance');
    const data = (body.Data && typeof body.Data === 'object' ? body.Data : body) as Body;
    const balance = typeof data.balance === 'number' ? data.balance : Number.parseFloat(String(data.balance));
    if (status < 200 || status >= 300 || body.ResponseStatus === 'fail' || !Number.isFinite(balance)) throw failure('balance', status, body);
    return balance;
  }

  /** Active sender names on the account (the docs answer 201 for this GET — any 2xx is fine). A bad token → 401. */
  async senders(apiKey: string): Promise<string[]> {
    const { status, body } = await this.request(apiKey, 'GET', '/v1/messages/senders');
    if (status < 200 || status >= 300 || !Array.isArray(body.senders)) throw failure('senders', status, body);
    return (body.senders as Body[])
      .filter((s) => typeof s.senderName === 'string' && (s.status === undefined || s.status === 'active'))
      .map((s) => s.senderName as string);
  }

  private async request(apiKey: string, method: 'GET' | 'POST', path: string, payload?: Body): Promise<{ status: number; body: Body }> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(payload && { 'Content-Type': 'application/json' }),
        },
        ...(payload && { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'manual',
      });
    } catch (error) {
      const cause = (error as { cause?: { code?: unknown } } | undefined)?.cause?.code;
      const reason =
        error instanceof Error && error.name === 'TimeoutError'
          ? 'timeout after 10 s'
          : `network error${typeof cause === 'string' ? ` (${cause})` : ''}`;
      throw new TaqnyatError(0, null, `${path}: ${reason}`);
    }
    const text = await response.text();
    let body: Body = {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Body;
    } catch {
      // Not JSON: the HTTP status decides.
    }
    return { status: response.status, body };
  }
}

function failure(what: string, status: number, body: Body): TaqnyatError {
  const errorCode = typeof body.errorCode === 'number' ? body.errorCode : Number.isInteger(Number(body.errorCode)) && body.errorCode != null ? Number(body.errorCode) : null;
  const nested = body.Error && typeof body.Error === 'object' ? (body.Error as Body) : null;
  const message = (typeof body.message === 'string' ? body.message : typeof nested?.MessageEn === 'string' ? nested.MessageEn : 'no message').slice(0, 160);
  return new TaqnyatError(status, errorCode, `${what} refused (HTTP ${status}${errorCode !== null ? `, code ${errorCode}` : ''}): ${message}`);
}
