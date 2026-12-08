import { Injectable } from '@nestjs/common';

const BASE_URL = 'https://api.authentica.sa/api/v2';
const TIMEOUT_MS = 10_000;

export type AuthenticaCredentials = { apiKey: string; templateId: number | null };

/** The provider could not be reached or refused the request (not "wrong code"). */
export class AuthenticaError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AuthenticaError';
  }
}

type Body = Record<string, unknown>;

/**
 * Authentica (https://docs.authentica.sa) generates the OTP, sends it by SMS and verifies it — the code never
 * reaches this server. Same provider and client as Sanad Car / Qimam. Phones go out as E.164 (+9665XXXXXXXX).
 *  - The API key travels only in the X-Authorization header, to this fixed host; redirects are never followed,
 *    so the key can't be forwarded elsewhere.
 *  - Errors carry the provider's short message only: never the phone number, code or key.
 */
@Injectable()
export class AuthenticaClient {
  async send(credentials: AuthenticaCredentials, phoneE164: string): Promise<void> {
    const { status, body } = await this.request(credentials.apiKey, 'POST', '/send-otp', {
      method: 'sms',
      phone: phoneE164,
      ...(credentials.templateId && { template_id: credentials.templateId }),
    });
    if (status < 200 || status >= 300 || body.success !== true) {
      throw new AuthenticaError(status, `send refused (HTTP ${status}): ${describe(body)}`);
    }
  }

  /** True for the right code; false for a wrong or expired one (Authentica answers 422 or status:false). */
  async verify(apiKey: string, phoneE164: string, code: string): Promise<boolean> {
    const { status, body } = await this.request(apiKey, 'POST', '/verify-otp', { phone: phoneE164, otp: code });
    if (status === 422) return false;
    if (status < 200 || status >= 300) throw new AuthenticaError(status, `verify failed (HTTP ${status}): ${describe(body)}`);
    return body.status === true;
  }

  /** Remaining credits. Also the way to check that a key is valid (401 otherwise). Sends nothing. */
  async balance(apiKey: string): Promise<number> {
    const { status, body } = await this.request(apiKey, 'GET', '/balance');
    const data = body.data as Body | undefined;
    if (status < 200 || status >= 300 || typeof data?.balance !== 'number') {
      throw new AuthenticaError(status, `balance failed (HTTP ${status}): ${describe(body)}`);
    }
    return data.balance;
  }

  private async request(apiKey: string, method: 'GET' | 'POST', path: string, payload?: Body): Promise<{ status: number; body: Body }> {
    let response: Response;
    try {
      response = await fetch(`${BASE_URL}${path}`, {
        method,
        headers: {
          Accept: 'application/json',
          'X-Authorization': apiKey,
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
      throw new AuthenticaError(0, `${path}: ${reason}`);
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

/** The provider's own message, shortened. */
function describe(body: Body): string {
  const errors = Array.isArray(body.errors) ? (body.errors as Body[]) : [];
  const message = typeof body.message === 'string' ? body.message : typeof errors[0]?.message === 'string' ? errors[0].message : 'no message';
  return String(message).slice(0, 160);
}
