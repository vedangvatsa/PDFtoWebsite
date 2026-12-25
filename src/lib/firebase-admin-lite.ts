/**
 * Zero-dependency Firebase Admin / Identity Toolkit / Firestore REST helper.
 * Uses Web Crypto (RSASSA-PKCS1-v1_5 SHA-256) + fetch so it runs cleanly inside
 * Cloudflare Workers without pulling firebase-admin into the 3 MB bundle cap.
 */

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CUSTOM_TOKEN_AUD =
  'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/identitytoolkit',
  'https://www.googleapis.com/auth/datastore',
].join(' ');

export interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export interface FirebaseAdminUserRecord {
  localId: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  photoUrl?: string;
}

let cachedSaKey: string | null = null;
let cachedSa: FirebaseServiceAccount | null = null;
let cachedAccessToken: { token: string; expiresAt: number } | null = null;
let cachedCryptoKey: { pem: string; key: CryptoKey } | null = null;

function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonToBase64Url(value: unknown): string {
  return bytesToBase64Url(utf8Bytes(JSON.stringify(value)));
}

function base64ToText(b64: string): string {
  const binary = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

export function resolveFirebaseServiceAccount(): FirebaseServiceAccount | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() || '';
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim() || '';
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.trim() || '';
  const projectId =
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() ||
    process.env.FIREBASE_PROJECT_ID?.trim() ||
    'web3-jobs-aggregator';

  const cacheKey = rawJson || `${projectId}|${clientEmail}|${privateKey.slice(0, 32)}`;
  if (cachedSa && cachedSaKey === cacheKey) return cachedSa;

  if (rawJson) {
    try {
      const parsedText = rawJson.startsWith('{') ? rawJson : base64ToText(rawJson);
      const parsed = JSON.parse(parsedText) as Partial<FirebaseServiceAccount>;
      if (parsed.project_id && parsed.client_email && parsed.private_key) {
        cachedSa = {
          project_id: parsed.project_id,
          client_email: parsed.client_email,
          private_key: parsed.private_key.replace(/\\n/g, '\n'),
        };
        cachedSaKey = cacheKey;
        return cachedSa;
      }
    } catch {
      return null;
    }
  }

  if (clientEmail && privateKey) {
    cachedSa = {
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey.replace(/\\n/g, '\n'),
    };
    cachedSaKey = cacheKey;
    return cachedSa;
  }

  return null;
}

export function isFirebaseAdminConfigured(): boolean {
  return resolveFirebaseServiceAccount() !== null;
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  if (cachedCryptoKey && cachedCryptoKey.pem === pem) return cachedCryptoKey.key;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(pem),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  cachedCryptoKey = { pem, key };
  return key;
}

async function signJwtRs256(
  payload: Record<string, unknown>,
  privateKeyPem: string,
): Promise<string> {
  const header = { alg: 'RS256', typ: 'JWT' };
  const unsigned = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
  const key = await importPrivateKey(privateKeyPem);
  const sigBuf = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, utf8Bytes(unsigned) as BufferSource);
  return `${unsigned}.${bytesToBase64Url(new Uint8Array(sigBuf))}`;
}

async function getAccessToken(sa: FirebaseServiceAccount): Promise<string> {
  const nowMs = Date.now();
  if (cachedAccessToken && cachedAccessToken.expiresAt > nowMs + 60_000) {
    return cachedAccessToken.token;
  }
  const nowSec = Math.floor(nowMs / 1000);
  const assertion = await signJwtRs256(
    {
      iss: sa.client_email,
      scope: GOOGLE_SCOPES,
      aud: TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    },
    sa.private_key,
  );
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Google OAuth token exchange failed (${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google OAuth token response missing access_token');
  }
  cachedAccessToken = {
    token: data.access_token,
    expiresAt: nowMs + (data.expires_in ?? 3600) * 1000,
  };
  return data.access_token;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', utf8Bytes(input) as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function generateNumericOtp(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String(bytes[i] % 10);
  }
  return out;
}

export function generateLinkToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function createFirebaseCustomToken(
  uid: string,
  claims?: Record<string, unknown>,
): Promise<string> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: CUSTOM_TOKEN_AUD,
    iat: nowSec,
    exp: nowSec + 3600,
    uid,
  };
  if (claims && Object.keys(claims).length > 0) {
    payload.claims = claims;
  }
  return signJwtRs256(payload, sa.private_key);
}

export async function lookupFirebaseUserByEmail(
  email: string,
): Promise<FirebaseAdminUserRecord | null> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const token = await getAccessToken(sa);
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${sa.project_id}/accounts:lookup`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: [email] }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    throw new Error(`Firebase accounts:lookup failed (${res.status})`);
  }
  const data = (await res.json()) as { users?: FirebaseAdminUserRecord[] };
  return data.users?.[0] ?? null;
}

export async function createFirebaseUser(
  email: string,
  emailVerified = true,
): Promise<FirebaseAdminUserRecord> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const token = await getAccessToken(sa);
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${sa.project_id}/accounts`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        localId: crypto.randomUUID(),
        email,
        emailVerified,
      }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Firebase accounts create failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as { localId: string; email?: string };
  return { localId: data.localId, email: data.email || email, emailVerified };
}

export async function markFirebaseEmailVerified(localId: string): Promise<void> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const token = await getAccessToken(sa);
  await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${sa.project_id}/accounts:update`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ localId, emailVerified: true }),
      signal: AbortSignal.timeout(10_000),
    },
  );
}

function toFsValue(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  return { stringValue: String(v) };
}

function fromFsValue(v: Record<string, unknown> | undefined): unknown {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  return null;
}

export async function firestoreAdminGetDoc(
  collection: string,
  docId: string,
): Promise<Record<string, unknown> | null> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const token = await getAccessToken(sa);
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore GET failed (${res.status})`);
  const data = (await res.json()) as { fields?: Record<string, Record<string, unknown>> };
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(data.fields || {})) {
    out[k] = fromFsValue(val);
  }
  return out;
}

export async function firestoreAdminSetDoc(
  collection: string,
  docId: string,
  fields: Record<string, unknown>,
): Promise<void> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) throw new Error('Firebase service account not configured');
  const token = await getAccessToken(sa);
  const encodedFields: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) encodedFields[k] = toFsValue(v);
  }
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: encodedFields }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!res.ok) {
    throw new Error(`Firestore PATCH failed (${res.status})`);
  }
}

export async function firestoreAdminDeleteDoc(collection: string, docId: string): Promise<void> {
  const sa = resolveFirebaseServiceAccount();
  if (!sa) return;
  const token = await getAccessToken(sa);
  await fetch(
    `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${encodeURIComponent(collection)}/${encodeURIComponent(docId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  ).catch(() => {});
}
