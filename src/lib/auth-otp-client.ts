/**
 * Browser caller for email OTP. One same-origin POST, then a single retry
 * when the network or the sign-in service drops the call.
 */

import { shouldRetryAuthOtp } from '@/lib/auth-otp';

export type AuthOtpRequest =
  | { action: 'send'; email: string; create?: boolean }
  | { action: 'verify'; email: string; token: string }
  | { action: 'verify_link'; email: string; linkToken: string };

export type AuthOtpCallResult =
  | { ok: true; customToken?: string; provider?: 'firebase' | 'supabase' }
  | { ok: false; message: string };

const RETRY_DELAY_MS = 400;

function messageFromBody(data: unknown): string {
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
    const text = data.error.trim();
    if (text && text !== '{}') return text;
  }
  return 'Could not reach the sign-in service. Please try again.';
}

export async function postAuthOtp(
  body: AuthOtpRequest,
  options?: {
    fetchImpl?: typeof fetch;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<AuthOtpCallResult> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const sleep = options?.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

  const attempt = async () => {
    const res = await fetchImpl('/api/auth/otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, data };
  };

  const finish = (status: number, ok: boolean, data: unknown): AuthOtpCallResult | 'retry' => {
    if (ok) {
      const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const customToken = typeof record?.customToken === 'string' ? record.customToken : undefined;
      const provider =
        record?.provider === 'firebase' || record?.provider === 'supabase'
          ? record.provider
          : undefined;
      return { ok: true, ...(customToken ? { customToken } : {}), ...(provider ? { provider } : {}) };
    }
    if (shouldRetryAuthOtp(status)) return 'retry';
    return { ok: false, message: messageFromBody(data) };
  };

  try {
    const first = await attempt();
    const decided = finish(first.status, first.ok, first.data);
    if (decided !== 'retry') return decided;
  } catch {
    // The request never completed. One more try below.
  }

  await sleep(RETRY_DELAY_MS);

  try {
    const second = await attempt();
    const decided = finish(second.status, second.ok, second.data);
    if (decided === 'retry') {
      return { ok: false, message: messageFromBody(second.data) };
    }
    return decided;
  } catch {
    return { ok: false, message: 'Network error. Check your connection and try again.' };
  }
}
