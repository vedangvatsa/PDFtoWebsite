import { createServerClient } from '@supabase/ssr';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { NextRequest, NextResponse } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import {
  AUTH_OTP_TYPES,
  classifyAuthOtpError,
  isValidAuthEmail,
  isValidAuthOtp,
  normalizeAuthEmail,
} from '@/lib/auth-otp';

export const dynamic = 'force-dynamic';

const SEND_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_WINDOW_MS = 15 * 60 * 1000;

function noStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

function errorResponse(status: number, error: string, code: string, hint: string): NextResponse {
  return noStore(NextResponse.json({ error, code, hint }, { status }));
}

function siteOrigin(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL || 'https://cvin.bio').replace(/\/$/, '');
}

function emailRedirectTo(): string {
  const next = encodeURIComponent('/editor');
  return `${siteOrigin()}/auth/callback?next=${next}&auth_method=email_link`;
}

function fetchWithTimeout(input: RequestInfo | URL, init?: RequestInit) {
  const timeout = AbortSignal.timeout(12_000);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return fetch(input, { ...init, signal });
}

function anonAuthClient() {
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: fetchWithTimeout },
  });
}

async function sessionAuthClient(response: NextResponse) {
  const cookieStore = await cookies();
  return createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value, options }) => {
          try {
            cookieStore.set(name, value, options);
          } catch {
            // Route Handler responses still receive the cookie below.
          }
          response.cookies.set(name, value, options);
        });
      },
    },
    global: { fetch: fetchWithTimeout },
  });
}

export async function POST(request: NextRequest) {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
    return errorResponse(500, 'Sign-in is temporarily unavailable.', 'INTERNAL_ERROR', 'Try again shortly.');
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse(400, 'Request body must be JSON.', 'AUTH_OTP_FAILED', 'Send {"action":"send","email":"..."} or {"action":"verify","email":"...","token":"..."}.');
  }

  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const action = record.action;
  const email = typeof record.email === 'string' ? normalizeAuthEmail(record.email) : '';
  if (!isValidAuthEmail(email)) {
    return errorResponse(400, 'Please enter a valid email address.', 'INVALID_EMAIL', 'Use a full address like you@example.com.');
  }

  if (action === 'send') {
    const ipLimit = rateLimit(request, { windowMs: SEND_WINDOW_MS, max: 8, scope: 'auth-otp-send' });
    if (ipLimit.limited) return noStore(rateLimitResponse(ipLimit.retryAfter, ipLimit));
    const emailLimit = rateLimit(request, { windowMs: SEND_WINDOW_MS, max: 4, scope: `auth-otp-send:${email}` });
    if (emailLimit.limited) return noStore(rateLimitResponse(emailLimit.retryAfter, emailLimit));

    const create = record.create !== false;
    try {
      const { error } = await anonAuthClient().auth.signInWithOtp({
        email,
        options: {
          emailRedirectTo: emailRedirectTo(),
          shouldCreateUser: create,
        },
      });
      if (error) {
        const classified = classifyAuthOtpError(error.message || '');
        console.error('auth otp send failed:', classified.code);
        return errorResponse(classified.status, classified.error, classified.code, classified.hint);
      }
    } catch (err) {
      const classified = classifyAuthOtpError(err instanceof Error ? err.message : '');
      console.error('auth otp send threw:', classified.code);
      return errorResponse(classified.status, classified.error, classified.code, classified.hint);
    }

    return noStore(NextResponse.json({ ok: true }));
  }

  if (action === 'verify') {
    const verifyLimit = rateLimit(request, { windowMs: VERIFY_WINDOW_MS, max: 20, scope: 'auth-otp-verify' });
    if (verifyLimit.limited) return noStore(rateLimitResponse(verifyLimit.retryAfter, verifyLimit));

    const token = typeof record.token === 'string' ? record.token.replace(/\D/g, '') : '';
    if (!isValidAuthOtp(token)) {
      return errorResponse(400, 'Enter the full code from your email.', 'AUTH_OTP_INVALID', 'The code is 8 digits.');
    }

    const response = noStore(NextResponse.json({ ok: true }));
    const supabase = await sessionAuthClient(response);
    let last = classifyAuthOtpError('Invalid or expired code');

    for (const type of AUTH_OTP_TYPES) {
      try {
        const { error } = await supabase.auth.verifyOtp({
          email,
          token,
          type: type as EmailOtpType,
        });
        if (!error) return response;
        last = classifyAuthOtpError(error.message || '');
        if (last.terminal) break;
      } catch (err) {
        last = classifyAuthOtpError(err instanceof Error ? err.message : '');
        if (last.terminal || last.code === 'AUTH_UPSTREAM_UNAVAILABLE') break;
      }
    }

    console.error('auth otp verify failed:', last.code);
    return errorResponse(last.status, last.error, last.code, last.hint);
  }

  return errorResponse(400, 'Unknown auth action.', 'AUTH_OTP_FAILED', 'Use action "send" or "verify".');
}
