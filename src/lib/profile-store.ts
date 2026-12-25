'use client';

import type { User, SupabaseClient } from '@supabase/supabase-js';
import {
  FIREBASE_PROJECT_ID,
  deleteCurrentFirebaseUser,
  firebaseSignOut,
  getFirebaseIdToken,
} from '@/lib/firebase';

export function isFirebaseUser(user: User | null | undefined): boolean {
  return user?.app_metadata?.provider === 'firebase';
}

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;

function decodeFirestoreValue(v: any): any {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue?.values || []).map(decodeFirestoreValue);
  if ('mapValue' in v) {
    const out: Record<string, any> = {};
    for (const [k, val] of Object.entries(v.mapValue?.fields || {})) {
      out[k] = decodeFirestoreValue(val);
    }
    return out;
  }
  return null;
}

function encodeFirestoreValue(v: any): any {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(encodeFirestoreValue) } };
  }
  if (typeof v === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) fields[k] = encodeFirestoreValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

function decodeDocFields(fields: Record<string, any> | undefined): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(fields || {})) {
    out[k] = decodeFirestoreValue(val);
  }
  return out;
}

async function fsGetProfileById(uid: string): Promise<any | null> {
  const token = await getFirebaseIdToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${FIRESTORE_BASE}/profiles/${encodeURIComponent(uid)}`, { headers });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore read failed (${res.status})`);
  const doc = await res.json();
  return doc?.fields ? decodeDocFields(doc.fields) : null;
}

async function fsWriteProfileById(uid: string, merged: Record<string, any>): Promise<void> {
  const token = await getFirebaseIdToken();
  if (!token) throw new Error('Not signed in with Firebase');
  const fields: Record<string, any> = {};
  for (const [k, val] of Object.entries(merged)) {
    if (val !== undefined) fields[k] = encodeFirestoreValue(val);
  }
  const res = await fetch(`${FIRESTORE_BASE}/profiles/${encodeURIComponent(uid)}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Firestore write failed (${res.status}): ${errText.slice(0, 160)}`);
  }
}

export async function isSlugTakenFirestore(slug: string, selfUserId?: string): Promise<boolean> {
  try {
    const res = await fetch(`${FIRESTORE_BASE}:runQuery`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'profiles' }],
          where: {
            fieldFilter: {
              field: { fieldPath: 'username' },
              op: 'EQUAL',
              value: { stringValue: slug },
            },
          },
          limit: 1,
        },
      }),
    });
    if (!res.ok) return false;
    const rows = await res.json();
    const doc = Array.isArray(rows) ? rows.find((r: any) => r.document)?.document : null;
    if (!doc?.name) return false;
    const docId = String(doc.name).split('/').pop();
    return Boolean(docId && docId !== selfUserId);
  } catch {
    return false;
  }
}

export async function mintUniqueSlugEverywhere(
  supabase: SupabaseClient | null,
  baseSlug: string,
  userId: string
): Promise<string> {
  const cleanBase = baseSlug || 'user';
  let newSlug = cleanBase;
  let attempt = 0;
  while (attempt < 100) {
    const takenFs = await isSlugTakenFirestore(newSlug, userId);
    let takenSb = false;
    if (!takenFs && supabase) {
      try {
        const { data: existing } = await supabase
          .from('profiles')
          .select('id')
          .eq('username', newSlug)
          .maybeSingle();
        takenSb = Boolean(existing && existing.id !== userId);
      } catch {
        takenSb = false;
      }
    }
    if (!takenFs && !takenSb) return newSlug;
    attempt++;
    newSlug = `${cleanBase}${attempt}`;
  }
  return `${cleanBase}-${Date.now().toString(36).slice(-4)}`;
}

export async function isSlugTakenEverywhere(
  supabase: SupabaseClient | null,
  slug: string,
  selfUserId: string
): Promise<boolean> {
  if (await isSlugTakenFirestore(slug, selfUserId)) return true;
  if (!supabase) return false;
  try {
    const { data } = await supabase.from('profiles').select('id').eq('username', slug).maybeSingle();
    return Boolean(data && data.id !== selfUserId);
  } catch {
    return false;
  }
}

export async function fetchOwnProfile(supabase: SupabaseClient, user: User): Promise<any | null> {
  if (isFirebaseUser(user)) {
    return await fsGetProfileById(user.id).catch(() => null);
  }
  try {
    const { data, error } = await supabase.from('profiles').select('*').eq('id', user.id).maybeSingle();
    if (!error && data) return data;
  } catch {
    // Fall back to Firestore if Supabase is unavailable
  }
  return await fsGetProfileById(user.id).catch(() => null);
}

function normalizeForFirestore(user: User, raw: Record<string, any>) {
  const fallbackName =
    String(raw.full_name || user.user_metadata?.full_name || user.user_metadata?.name || 'Your Name').trim() ||
    'Your Name';
  const fallbackUser = String(raw.username || 'profile').trim() || 'profile';
  return {
    ...raw,
    id: user.id,
    username: fallbackUser.slice(0, 100),
    full_name: fallbackName.slice(0, 200),
    updated_at: new Date().toISOString(),
  };
}

export async function upsertOwnProfile(
  supabase: SupabaseClient,
  user: User,
  payload: Record<string, any>
): Promise<{ error: Error | null }> {
  if (isFirebaseUser(user)) {
    try {
      const existing = (await fsGetProfileById(user.id).catch(() => null)) || {};
      const merged = normalizeForFirestore(user, { ...existing, ...payload });
      await fsWriteProfileById(user.id, merged);
      return { error: null };
    } catch (err: any) {
      return { error: err instanceof Error ? err : new Error(String(err)) };
    }
  }

  let sbErr: Error | null = null;
  try {
    const { error } = await supabase.from('profiles').upsert(payload);
    if (error) sbErr = new Error(error.message);
  } catch (err: any) {
    sbErr = err instanceof Error ? err : new Error(String(err));
  }
  return { error: sbErr };
}

export async function updateOwnProfile(
  supabase: SupabaseClient,
  user: User,
  patch: Record<string, any>
): Promise<{ error: Error | null }> {
  if (isFirebaseUser(user)) {
    return upsertOwnProfile(supabase, user, patch);
  }
  try {
    const { error } = await supabase.from('profiles').update(patch).eq('id', user.id);
    return { error: error ? new Error(error.message) : null };
  } catch (err: any) {
    return { error: err instanceof Error ? err : new Error(String(err)) };
  }
}

export async function deleteFirebaseOwnAccount(user: User) {
  const token = await getFirebaseIdToken();
  if (token) {
    await fetch(`${FIRESTORE_BASE}/profiles/${encodeURIComponent(user.id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {});
  }
  await deleteCurrentFirebaseUser();
}

export async function signOutEverywhere(supabase: SupabaseClient) {
  await Promise.allSettled([firebaseSignOut(), supabase.auth.signOut()]);
}
