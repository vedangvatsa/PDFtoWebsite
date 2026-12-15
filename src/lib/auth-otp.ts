/**
 * Email OTP helpers shared by the same-origin /api/auth/otp route and the
 * browser caller. The browser used to call Supabase directly; those calls
 * fail closed as "Failed to fetch" when the device cannot reach supabase.co.
 */

import { EMAIL_OTP_LENGTH, friendlyAuthError } from '@/lib/auth-utils';

export const AUTH_OTP_TYPES = ['email', 'signup', 'magiclink'] as const;
export type AuthOtpType = (typeof AUTH_OTP_TYPES)[number];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeAuthEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidAuthEmail(email: string): boolean {
  return email.length <= 320 && EMAIL_RE.test(email);
}

export function isValidAuthOtp(token: string): boolean {
  return new RegExp(`^\\d{${EMAIL_OTP_LENGTH}}$`).test(token);
}

/** Statuses the browser should try once more. Invalid codes are not retryable. */
export function shouldRetryAuthOtp(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export type AuthOtpErrorCode =
  | 'RATE_LIMITED'
  | 'INVALID_EMAIL'
  | 'AUTH_OTP_INVALID'
  | 'AUTH_SIGNUPS_DISABLED'
  | 'AUTH_UPSTREAM_UNAVAILABLE'
  | 'AUTH_OTP_FAILED';

export interface ClassifiedAuthOtpError {
  status: number;
  code: AuthOtpErrorCode;
  error: string;
  hint: string;
  /** Stop trying other OTP types (the token is dead). */
  terminal: boolean;
}

function isEmptyAuthError(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed === '' || trimmed === '{}' || trimmed === 'null' || trimmed === 'undefined';
}

function isUpstreamAuthError(raw: string): boolean {
  const m = raw.toLowerCase();
  return (
    isEmptyAuthError(raw) ||
    m.includes('failed to fetch') ||
    m.includes('load failed') ||
    m.includes('networkerror') ||
    m.includes('network error') ||
    m.includes('aborted') ||
    m.includes('timeout') ||
    m.includes('timed out') ||
    m.includes('econnreset') ||
    m.includes('fetch failed')
  );
}

/** Map a Supabase auth error into the public error envelope. */
export function classifyAuthOtpError(raw: string): ClassifiedAuthOtpError {
  const message = raw.trim();
  const m = message.toLowerCase();

  if (isUpstreamAuthError(message)) {
    return {
      status: 503,
      code: 'AUTH_UPSTREAM_UNAVAILABLE',
      error: 'Could not reach the sign-in service. Please try again.',
      hint: 'Retry the same request once. The code was not consumed when the upstream call failed.',
      terminal: false,
    };
  }

  if (m.includes('rate limit') || m.includes('too many') || m.includes('exceeded') || m.includes('only request this after')) {
    return {
      status: 429,
      code: 'RATE_LIMITED',
      error: friendlyAuthError(message),
      hint: 'Wait before requesting another code.',
      terminal: true,
    };
  }

  if (m.includes('valid email') || m.includes('invalid email') || m.includes('unable to validate')) {
    return {
      status: 400,
      code: 'INVALID_EMAIL',
      error: friendlyAuthError(message),
      hint: 'Send a real email address.',
      terminal: true,
    };
  }

  if (m.includes('signups not allowed') || m.includes('signup is disabled')) {
    return {
      status: 403,
      code: 'AUTH_SIGNUPS_DISABLED',
      error: friendlyAuthError(message),
      hint: 'Use an existing account or continue with Google.',
      terminal: true,
    };
  }

  if (
    m.includes('token has expired') ||
    m.includes('otp has expired') ||
    (m.includes('token') && m.includes('invalid')) ||
    m.includes('invalid otp') ||
    m.includes('email link is invalid')
  ) {
    return {
      status: 400,
      code: 'AUTH_OTP_INVALID',
      error: friendlyAuthError(message),
      hint: 'Request a new code and enter all digits from the latest email.',
      terminal: m.includes('expired'),
    };
  }

  return {
    status: 400,
    code: 'AUTH_OTP_FAILED',
    error: friendlyAuthError(message) || 'Something went wrong. Please try again.',
    hint: 'Try the code again, or request a new email.',
    terminal: false,
  };
}
