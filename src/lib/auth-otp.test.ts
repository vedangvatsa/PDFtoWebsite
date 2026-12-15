import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyAuthOtpError, isValidAuthEmail, isValidAuthOtp, shouldRetryAuthOtp } from './auth-otp';
import { postAuthOtp } from './auth-otp-client';

it('treats browser fetch failures as a retryable upstream outage', () => {
  for (const raw of ['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', '{}', '']) {
    const classified = classifyAuthOtpError(raw);
    assert.equal(classified.status, 503);
    assert.equal(classified.code, 'AUTH_UPSTREAM_UNAVAILABLE');
    assert.equal(classified.error.includes('{}'), false);
    assert.equal(shouldRetryAuthOtp(classified.status), true);
  }
  assert.equal(shouldRetryAuthOtp(400), false);
  assert.equal(shouldRetryAuthOtp(429), false);
});

it('keeps a bad code from being retried or retried as a new signup', () => {
  const expired = classifyAuthOtpError('Token has expired or is invalid');
  assert.equal(expired.code, 'AUTH_OTP_INVALID');
  assert.equal(expired.terminal, true);
  assert.equal(expired.status, 400);
  const disabled = classifyAuthOtpError('Signups not allowed for otp');
  assert.equal(disabled.code, 'AUTH_SIGNUPS_DISABLED');
  assert.equal(disabled.status, 403);
});

it('accepts a normal email and an 8-digit code', () => {
  assert.equal(isValidAuthEmail('person@example.com'), true);
  assert.equal(isValidAuthEmail('not-an-email'), false);
  assert.equal(isValidAuthOtp('12345678'), true);
  assert.equal(isValidAuthOtp('1234'), false);
});

it('retries a dropped request once, and does not retry an invalid code', async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls += 1;
    if (calls === 1) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  const result = await postAuthOtp(
    { action: 'send', email: 'person@example.com' },
    { fetchImpl, sleep: async () => {} },
  );
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2);

  let badCalls = 0;
  const badFetch = (async () => {
    badCalls += 1;
    return new Response(JSON.stringify({ error: 'That code is invalid or has expired.', code: 'AUTH_OTP_INVALID' }), { status: 400 });
  }) as typeof fetch;
  const bad = await postAuthOtp(
    { action: 'verify', email: 'person@example.com', token: '12345678' },
    { fetchImpl: badFetch, sleep: async () => {} },
  );
  assert.equal(bad.ok, false);
  assert.equal(badCalls, 1);
});

it('email forms call the same-origin route instead of the browser Supabase client', () => {
  const dialog = readFileSync(new URL('../components/login-dialog.tsx', import.meta.url), 'utf8');
  const signup = readFileSync(new URL('../app/signup/signup-form.tsx', import.meta.url), 'utf8');
  const route = readFileSync(new URL('../app/api/auth/otp/route.ts', import.meta.url), 'utf8');
  for (const source of [dialog, signup]) {
    assert.match(source, /postAuthOtp\(\{ action: 'send'/);
    assert.match(source, /postAuthOtp\(\{ action: 'verify'/);
    assert.doesNotMatch(source, /signInWithOtp|verifyOtp/);
  }
  assert.match(route, /signInWithOtp/);
  assert.match(route, /verifyOtp/);
  assert.match(route, /emailRedirectTo/);
});
