const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'AIzaSyC2F187ZSGxrJGiSL8hniGJ4uxZwshykPc',
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || 'web3-jobs-aggregator.firebaseapp.com',
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'web3-jobs-aggregator',
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'web3-jobs-aggregator.firebasestorage.app',
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || '227783834156',
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || '1:227783834156:web:d4c85206293ad792f5ef89',
};

export const FIREBASE_PROJECT_ID = firebaseConfig.projectId;

const FIREBASE_APP_CDN = 'https://www.gstatic.com/firebasejs/11.6.0/firebase-app.js';
const FIREBASE_AUTH_CDN = 'https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js';

export interface FirebaseAuthUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
  metadata?: { creationTime?: string };
  getIdToken: () => Promise<string>;
  delete: () => Promise<void>;
}

let cachedPromise: Promise<{ appMod: any; authMod: any; auth: any } | null> | null = null;

async function loadFirebaseClient() {
  if (typeof window === 'undefined') return null;
  if (!cachedPromise) {
    cachedPromise = (async () => {
      const [appMod, authMod] = await Promise.all([
        import(/* webpackIgnore: true */ FIREBASE_APP_CDN),
        import(/* webpackIgnore: true */ FIREBASE_AUTH_CDN),
      ]);
      const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(firebaseConfig);
      const auth = authMod.getAuth(app);
      return { appMod, authMod, auth };
    })().catch((err) => {
      cachedPromise = null;
      throw err;
    });
  }
  return cachedPromise;
}

export async function signInWithFirebaseGoogle(): Promise<FirebaseAuthUser> {
  const ctx = await loadFirebaseClient();
  if (!ctx) throw new Error('Browser environment required');
  const provider = new ctx.authMod.GoogleAuthProvider();
  const cred = await ctx.authMod.signInWithPopup(ctx.auth, provider);
  return cred.user as FirebaseAuthUser;
}

export async function signInWithFirebaseCustomToken(
  customToken: string
): Promise<FirebaseAuthUser> {
  const ctx = await loadFirebaseClient();
  if (!ctx) throw new Error('Browser environment required');
  const cred = await ctx.authMod.signInWithCustomToken(ctx.auth, customToken);
  return cred.user as FirebaseAuthUser;
}

export async function onFirebaseAuthChange(
  cb: (user: FirebaseAuthUser | null) => void
): Promise<() => void> {
  try {
    const ctx = await loadFirebaseClient();
    if (!ctx) {
      cb(null);
      return () => {};
    }
    return ctx.authMod.onAuthStateChanged(ctx.auth, cb);
  } catch {
    cb(null);
    return () => {};
  }
}

export async function getFirebaseIdToken(): Promise<string | null> {
  try {
    const ctx = await loadFirebaseClient();
    const u = ctx?.auth?.currentUser;
    if (!u) return null;
    return await u.getIdToken();
  } catch {
    return null;
  }
}

export async function firebaseSignOut(): Promise<void> {
  try {
    const ctx = await loadFirebaseClient();
    if (ctx?.auth) await ctx.authMod.signOut(ctx.auth);
  } catch {
    // Ignore if not loaded
  }
}

export async function deleteCurrentFirebaseUser(): Promise<void> {
  const ctx = await loadFirebaseClient();
  const u = ctx?.auth?.currentUser;
  if (u) await u.delete();
}
