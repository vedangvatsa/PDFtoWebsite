'use client';

import React, { createContext, useContext, useEffect, useState, useMemo } from 'react';
import { createClient } from '../utils/supabase/client';
import type { User } from '@supabase/supabase-js';
import { getFirebaseRedirectUser, onFirebaseAuthChange, type FirebaseAuthUser } from '@/lib/firebase';

// Re-export what the app expects
export interface UserHookResult { 
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
}

export const AuthContext = createContext<UserHookResult | undefined>(undefined);

function mapFirebaseUser(fbUser: FirebaseAuthUser): User {
  return {
    id: fbUser.uid,
    email: fbUser.email || '',
    app_metadata: { provider: 'firebase' },
    user_metadata: {
      full_name: fbUser.displayName || '',
      name: fbUser.displayName || '',
      avatar_url: fbUser.photoURL || '',
    },
    aud: 'authenticated',
    created_at: fbUser.metadata?.creationTime || new Date().toISOString(),
  } as unknown as User;
}

export function SupabaseClientProvider({ children }: { children: React.ReactNode }) {
  const [sbUser, setSbUser] = useState<User | null>(null);
  const [fbUser, setFbUser] = useState<User | null>(null);
  const [sbReady, setSbReady] = useState(false);
  const [fbReady, setFbReady] = useState(false);
  const supabase = createClient();

  useEffect(() => {
    let active = true;
    let unsubFb: (() => void) | undefined;

    // Never let a slow/unhealthy Supabase auth check block Firebase Auth hydration indefinitely.
    const sbTimeout = setTimeout(() => {
      if (active) setSbReady(true);
    }, 6000);

    supabase.auth.getUser()
      .then(({ data }) => {
        if (active) setSbUser(data.user);
      })
      .catch((err) => {
        console.error('Supabase auth retrieval failed:', err);
        if (active) setSbUser(null);
      })
      .finally(() => {
        clearTimeout(sbTimeout);
        if (active) setSbReady(true);
      });

    const { data: authListener } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        if (active) setSbUser(session?.user ?? null);
      }
    );

    // Pick up any fallback signInWithRedirect result seamlessly.
    getFirebaseRedirectUser().then((redirectUser) => {
      if (active && redirectUser) {
        setFbUser(mapFirebaseUser(redirectUser));
        setFbReady(true);
      }
    });

    onFirebaseAuthChange((u) => {
      if (!active) return;
      setFbUser(u ? mapFirebaseUser(u) : null);
      setFbReady(true);
    }).then((unsub) => {
      if (active) unsubFb = unsub;
      else unsub();
    });

    return () => {
      active = false;
      clearTimeout(sbTimeout);
      authListener.subscription.unsubscribe();
      if (unsubFb) unsubFb();
    };
  }, [supabase.auth]);

  const user = sbUser || fbUser;
  const loading = !sbReady || !fbReady;
  const value = useMemo(() => ({ user, isUserLoading: loading, userError: null }), [user, loading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useUser = (): UserHookResult => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useUser must be used within a SupabaseClientProvider');
  }
  return context;
};

