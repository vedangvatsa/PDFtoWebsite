'use client';

import React, { createContext, useContext, useEffect, useState, useMemo } from 'react';
import { createClient } from '../utils/supabase/client';
import type { User } from '@supabase/supabase-js';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import { firebaseAuth } from '@/lib/firebase';

// Re-export what the app expects
export interface UserHookResult { 
  user: User | null;
  isUserLoading: boolean;
  userError: Error | null;
}

export const AuthContext = createContext<UserHookResult | undefined>(undefined);

function mapFirebaseUser(fbUser: FirebaseUser): User {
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
    supabase.auth.getUser()
      .then(({ data }) => {
        setSbUser(data.user);
      })
      .catch((err) => {
        console.error('Supabase auth retrieval failed:', err);
        setSbUser(null);
      })
      .finally(() => {
        setSbReady(true);
      });

    const { data: authListener } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setSbUser(session?.user ?? null);
      }
    );

    const unsubFirebase = onAuthStateChanged(firebaseAuth, (u) => {
      setFbUser(u ? mapFirebaseUser(u) : null);
      setFbReady(true);
    });

    return () => {
      authListener.subscription.unsubscribe();
      unsubFirebase();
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

