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
import { EMAIL_OTP_LENGTH } from '@/lib/auth-utils';
import {
  createFirebaseCustomToken,
  createFirebaseUser,
  firestoreAdminDeleteDoc,
  firestoreAdminGetDoc,
  firestoreAdminSetDoc,
  generateLinkToken,
  generateNumericOtp,
  isFirebaseAdminConfigured,
  lookupFirebaseUserByEmail,
  markFirebaseEmailVerified,
  sha256Hex,
  timingSafeEqualStr,
} from '@/lib/firebase-admin-lite';

export const dynamic = 'force-dynamic';

const SEND_WINDOW_MS = 15 * 60 * 1000;
const VERIFY_WINDOW_MS = 15 * 60 * 1000;
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 45 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_COLLECTION = 'auth_otps';

function useFirebaseOtp(): boolean {
  return isFirebaseAdminConfigured() && Boolean(process.env.RESEND_API_KEY?.trim());
}

async function sendOtpViaResend(email: string, code: string, linkUrl: string): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY!.trim();
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'X-Entity-Ref-ID': crypto.randomUUID(),
    },
    body: JSON.stringify({
      from: 'CVin.Bio <hi@cvin.bio>',
      to: [email],
      subject: `Your CVin.Bio login code: ${code}`,
      text: [
        `Your CVin.Bio sign-in code is: ${code}`,
        '',
        'Enter this 8-digit code in the browser tab where you started.',
        `Or open this link directly: ${linkUrl}`,
        '',
        'This code expires in 10 minutes. If you did not request it, you can ignore this email.',
      ].join('\n'),
      html: `
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:480px;margin:0 auto;padding:28px 24px;color:#111;">
          <h2 style="font-size:20px;font-weight:700;margin:0 0 12px 0;">Sign in to CVin.Bio</h2>
          <p style="font-size:14px;line-height:1.5;color:#444;margin:0 0 18px 0;">
            Enter this ${EMAIL_OTP_LENGTH}-digit verification code to continue:
          </p>
          <div style="font-size:32px;font-weight:700;letter-spacing:6px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f4f4f5;border-radius:10px;padding:16px;text-align:center;margin:0 0 20px 0;">
            ${code}
          </div>
          <p style="font-size:13px;line-height:1.5;color:#555;margin:0 0 18px 0;text-align:center;">
            Or sign in directly with one click:
          </p>
          <p style="text-align:center;margin:0 0 24px 0;">
            <a href="${linkUrl}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:11px 22px;border-radius:8px;">Sign in to CVin.Bio</a>
          </p>
          <p style="font-size:12px;color:#71717a;margin:0;">
            This code and link expire in 10 minutes. If you didn&apos;t request this email, you can safely ignore it.
          </p>
        </div>
      `,
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Resend failed (${res.status}): ${body.slice(0, 160)}`);
  }
}

async function handleFirebaseSend(email: string, create: boolean): Promise<NextResponse> {
  if (!create) {
    const existingUser = await lookupFirebaseUserByEmail(email);
    if (!existingUser) {
      return errorResponse(
        400,
        'No account found with this email.',
        'AUTH_SIGNUPS_DISABLED',
        'Create an account from the signup page first.',
      );
    }
  }

  const docId = await sha256Hex(email);
  const existingDoc = await firestoreAdminGetDoc(OTP_COLLECTION, docId);
  const now = Date.now();
  const lastSentAt = Number(existingDoc?.lastSentAt || 0);
  if (lastSentAt > 0 && now - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
    return errorResponse(
      429,
      'Please wait a few seconds before requesting another code.',
      'RATE_LIMITED',
      'Wait before requesting another code.',
    );
  }

  const code = generateNumericOtp(EMAIL_OTP_LENGTH);
  const linkToken = generateLinkToken();
  const salt = generateLinkToken().slice(0, 16);
  const [codeHash, linkHash] = await Promise.all([
    sha256Hex(`${salt}:code:${email}:${code}`),
    sha256Hex(`${salt}:link:${email}:${linkToken}`),
  ]);

  await firestoreAdminSetDoc(OTP_COLLECTION, docId, {
    salt,
    codeHash,
    linkHash,
    allowCreate: create,
    attempts: 0,
    lastSentAt: now,
    expiresAt: now + OTP_TTL_MS,
  });

  const next = encodeURIComponent('/editor');
  const linkUrl = `${siteOrigin()}/auth/callback?fb_otp=${encodeURIComponent(linkToken)}&email=${encodeURIComponent(email)}&auth_method=email_link&next=${next}`;
  try {
    await sendOtpViaResend(email, code, linkUrl);
  } catch (err) {
    await firestoreAdminDeleteDoc(OTP_COLLECTION, docId);
    console.error('firebase otp resend send failed:', err instanceof Error ? err.message : err);
    return errorResponse(
      503,
      'Could not send the sign-in email. Please try again.',
      'AUTH_UPSTREAM_UNAVAILABLE',
      'Retry the same request once.',
    );
  }

  return noStore(NextResponse.json({ ok: true, provider: 'firebase' }));
}

async function handleFirebaseVerify(
  email: string,
  secret: string,
  isLink: boolean,
): Promise<NextResponse> {
  const docId = await sha256Hex(email);
  const doc = await firestoreAdminGetDoc(OTP_COLLECTION, docId);
  if (!doc) {
    return errorResponse(
      400,
      'That code is invalid or has expired. Request a new one.',
      'AUTH_OTP_INVALID',
      'Request a fresh code and enter it within 10 minutes.',
    );
  }

  const now = Date.now();
  const expiresAt = Number(doc.expiresAt || 0);
  const attempts = Number(doc.attempts || 0);
  if (!expiresAt || now > expiresAt) {
    await firestoreAdminDeleteDoc(OTP_COLLECTION, docId);
    return errorResponse(
      400,
      'That code is invalid or has expired. Request a new one.',
      'AUTH_OTP_INVALID',
      'Request a fresh code and enter it within 10 minutes.',
    );
  }
  if (attempts >= OTP_MAX_ATTEMPTS) {
    await firestoreAdminDeleteDoc(OTP_COLLECTION, docId);
    return errorResponse(
      429,
      'Too many invalid attempts. Request a new code.',
      'RATE_LIMITED',
      'Request a new code and try again.',
    );
  }

  const salt = String(doc.salt || '');
  const expectedHash = String((isLink ? doc.linkHash : doc.codeHash) || '');
  const actualHash = await sha256Hex(`${salt}:${isLink ? 'link' : 'code'}:${email}:${secret}`);
  if (!salt || !expectedHash || !timingSafeEqualStr(expectedHash, actualHash)) {
    await firestoreAdminSetDoc(OTP_COLLECTION, docId, {
      ...doc,
      attempts: attempts + 1,
    });
    return errorResponse(
      400,
      isLink
        ? 'That sign-in link is invalid or has expired. Request a new one.'
        : `That code is invalid or has expired. Enter the full ${EMAIL_OTP_LENGTH}-digit code from your latest email, or request a new one.`,
      'AUTH_OTP_INVALID',
      'Check your latest email or request a new code.',
    );
  }

  await firestoreAdminDeleteDoc(OTP_COLLECTION, docId);

  let fbUser = await lookupFirebaseUserByEmail(email);
  if (!fbUser) {
    if (doc.allowCreate === false) {
      return errorResponse(
        400,
        'No account found with this email.',
        'AUTH_SIGNUPS_DISABLED',
        'Create an account from the signup page first.',
      );
    }
    fbUser = await createFirebaseUser(email, true);
  } else if (!fbUser.emailVerified) {
    await markFirebaseEmailVerified(fbUser.localId);
  }

  const customToken = await createFirebaseCustomToken(fbUser.localId);
  return noStore(NextResponse.json({ ok: true, provider: 'firebase', customToken }));
}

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

  const firebaseReady = useFirebaseOtp();

  if (action === 'send') {
    const ipLimit = rateLimit(request, { windowMs: SEND_WINDOW_MS, max: 8, scope: 'auth-otp-send' });
    if (ipLimit.limited) return noStore(rateLimitResponse(ipLimit.retryAfter, ipLimit));
    const emailLimit = rateLimit(request, { windowMs: SEND_WINDOW_MS, max: 4, scope: `auth-otp-send:${email}` });
    if (emailLimit.limited) return noStore(rateLimitResponse(emailLimit.retryAfter, emailLimit));

    const create = record.create !== false;
    if (firebaseReady) {
      try {
        return await handleFirebaseSend(email, create);
      } catch (err) {
        console.error('firebase otp send threw:', err instanceof Error ? err.message : err);
        return errorResponse(503, 'Could not reach the sign-in service. Please try again.', 'AUTH_UPSTREAM_UNAVAILABLE', 'Retry the same request once.');
      }
    }

    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      return errorResponse(500, 'Sign-in is temporarily unavailable.', 'INTERNAL_ERROR', 'Try again shortly.');
    }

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

    return noStore(NextResponse.json({ ok: true, provider: 'supabase' }));
  }

  if (action === 'verify_link') {
    const verifyLimit = rateLimit(request, { windowMs: VERIFY_WINDOW_MS, max: 20, scope: 'auth-otp-verify' });
    if (verifyLimit.limited) return noStore(rateLimitResponse(verifyLimit.retryAfter, verifyLimit));
    const linkToken = typeof record.linkToken === 'string' ? record.linkToken.trim() : '';
    if (linkToken.length < 32 || linkToken.length > 128) {
      return errorResponse(400, 'That sign-in link is invalid or has expired.', 'AUTH_OTP_INVALID', 'Request a new code and try again.');
    }
    if (!firebaseReady) {
      return errorResponse(400, 'That sign-in link is invalid or has expired.', 'AUTH_OTP_INVALID', 'Request a new code and try again.');
    }
    try {
      return await handleFirebaseVerify(email, linkToken, true);
    } catch (err) {
      console.error('firebase otp verify_link threw:', err instanceof Error ? err.message : err);
      return errorResponse(503, 'Could not reach the sign-in service. Please try again.', 'AUTH_UPSTREAM_UNAVAILABLE', 'Retry the same request once.');
    }
  }

  if (action === 'verify') {
    const verifyLimit = rateLimit(request, { windowMs: VERIFY_WINDOW_MS, max: 20, scope: 'auth-otp-verify' });
    if (verifyLimit.limited) return noStore(rateLimitResponse(verifyLimit.retryAfter, verifyLimit));

    const token = typeof record.token === 'string' ? record.token.replace(/\D/g, '') : '';
    if (!isValidAuthOtp(token)) {
      return errorResponse(400, 'Enter the full code from your email.', 'AUTH_OTP_INVALID', 'The code is 8 digits.');
    }

    if (firebaseReady) {
      try {
        return await handleFirebaseVerify(email, token, false);
      } catch (err) {
        console.error('firebase otp verify threw:', err instanceof Error ? err.message : err);
        return errorResponse(503, 'Could not reach the sign-in service. Please try again.', 'AUTH_UPSTREAM_UNAVAILABLE', 'Retry the same request once.');
      }
    }

    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      return errorResponse(500, 'Sign-in is temporarily unavailable.', 'INTERNAL_ERROR', 'Try again shortly.');
    }

    const response = noStore(NextResponse.json({ ok: true, provider: 'supabase' }));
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
