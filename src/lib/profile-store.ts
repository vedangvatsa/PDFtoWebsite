'use client';

import type { User } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  setDoc,
  where,
} from 'firebase/firestore';
import { firebaseAuth, firestoreDb } from '@/lib/firebase';

export function isFirebaseUser(user: User | null | undefined): boolean {
  return user?.app_metadata?.provider === 'firebase';
}

export async function isSlugTakenFirestore(slug: string, selfUserId?: string): Promise<boolean> {
  try {
    const q = query(
      collection(firestoreDb, 'profiles'),
      where('username', '==', slug),
      limit(1)
    );
    const snap = await getDocs(q);
    if (snap.empty) return false;
    return snap.docs[0].id !== selfUserId;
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
    const snap = await getDoc(doc(firestoreDb, 'profiles', user.id));
    return snap.exists() ? snap.data() : null;
  }
  try {
    const { data, error } = await supabase.from('profiles').select('*').eq('id', user.id).maybeSingle();
    if (!error && data) return data;
  } catch {
    // Fall back to Firestore if Supabase is unavailable
  }
  try {
    const snap = await getDoc(doc(firestoreDb, 'profiles', user.id));
    return snap.exists() ? snap.data() : null;
  } catch {
    return null;
  }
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
      const ref = doc(firestoreDb, 'profiles', user.id);
      const snap = await getDoc(ref);
      const existing = snap.exists() ? snap.data() : {};
      const merged = normalizeForFirestore(user, { ...existing, ...payload });
      await setDoc(ref, merged, { merge: true });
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

  try {
    const ref = doc(firestoreDb, 'profiles', user.id);
    const snap = await getDoc(ref);
    const existing = snap.exists() ? snap.data() : {};
    await setDoc(ref, normalizeForFirestore(user, { ...existing, ...payload }), { merge: true });
    return { error: null };
  } catch {
    return { error: sbErr };
  }
}

export async function updateOwnProfile(
  supabase: SupabaseClient,
  user: User,
  patch: Record<string, any>
): Promise<{ error: Error | null }> {
  if (isFirebaseUser(user)) {
    return upsertOwnProfile(supabase, user, patch);
  }

  let sbErr: Error | null = null;
  try {
    const { error } = await supabase.from('profiles').update(patch).eq('id', user.id);
    if (error) sbErr = new Error(error.message);
  } catch (err: any) {
    sbErr = err instanceof Error ? err : new Error(String(err));
  }

  try {
    const ref = doc(firestoreDb, 'profiles', user.id);
    const snap = await getDoc(ref);
    const existing = snap.exists() ? snap.data() : {};
    await setDoc(ref, normalizeForFirestore(user, { ...existing, ...patch }), { merge: true });
    return { error: null };
  } catch {
    return { error: sbErr };
  }
}

export async function deleteFirebaseOwnAccount(user: User) {
  await deleteDoc(doc(firestoreDb, 'profiles', user.id));
  if (firebaseAuth.currentUser) {
    await firebaseAuth.currentUser.delete();
  }
}

export async function signOutEverywhere(supabase: SupabaseClient) {
  await Promise.allSettled([firebaseAuth.signOut(), supabase.auth.signOut()]);
}
