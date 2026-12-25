"use client";

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useToast } from '@/hooks/use-toast';
import { Icons } from '@/components/icons';
import { GoogleIcon } from '@/components/google-icon';
import { EMAIL_OTP_LENGTH, friendlyAuthError, normalizeEmailOtp } from '@/lib/auth-utils';
import {
  preloadFirebaseClient,
  signInWithFirebaseCustomToken,
  signInWithFirebaseGoogle,
  type FirebaseAuthUser,
} from '@/lib/firebase';
import { mintUniqueSlugEverywhere, upsertOwnProfile, fetchOwnProfile } from '@/lib/profile-store';
import { createClient } from '@/utils/supabase/client';
import { postAuthOtp } from '@/lib/auth-otp-client';
import { Mail } from 'lucide-react';
import posthog from 'posthog-js';
import { AUTH_EVENTS } from '@/lib/posthog-events';

export function LoginDialog({
  trigger,
  allowSignup = true,
}: {
  trigger?: React.ReactNode;
  allowSignup?: boolean;
} = {}) {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [emailSent, setEmailSent] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const { toast } = useToast();
  const router = useRouter();

  useEffect(() => {
    if (open) preloadFirebaseClient();
  }, [open]);

  const handleSendEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setIsLoading(true);
    const result = await postAuthOtp({ action: 'send', email, create: allowSignup });
    if (!result.ok) {
      const msg = friendlyAuthError(result.message);
      setAuthError(msg);
      posthog.capture(AUTH_EVENTS.MAGIC_LINK_FAILED, { error: result.message, from: 'login_dialog' });
      toast({ variant: 'destructive', title: 'Error', description: msg });
    } else {
      posthog.capture(AUTH_EVENTS.MAGIC_LINK_SENT, { from: 'login_dialog' });
      setEmailSent(true);
    }
    setIsLoading(false);
  };

  const ensureFirebaseProfile = async (fbUser: FirebaseAuthUser) => {
    const supabase = createClient();
    const pseudoUser = {
      id: fbUser.uid,
      email: fbUser.email || '',
      app_metadata: { provider: 'firebase' },
      user_metadata: {
        full_name: fbUser.displayName || '',
        name: fbUser.displayName || '',
        avatar_url: fbUser.photoURL || '',
      },
    } as any;
    const existing = await fetchOwnProfile(supabase, pseudoUser);
    if (!existing) {
      const baseName = (fbUser.displayName || fbUser.email?.split('@')[0] || 'profile').trim() || 'User';
      const firstWord = baseName.toLowerCase().split(/\s+/)[0]?.replace(/[^a-z0-9]/g, '') || 'profile';
      const uniqueSlug = await mintUniqueSlugEverywhere(supabase, firstWord, fbUser.uid);
      await upsertOwnProfile(supabase, pseudoUser, {
        id: fbUser.uid,
        username: uniqueSlug,
        full_name: baseName.slice(0, 200),
        email: fbUser.email || '',
        links: fbUser.email ? [{ type: 'email', value: fbUser.email }] : [],
        experience: [],
        education: [],
        skills: [],
        custom_sections: [],
        profile_picture_url: fbUser.photoURL || '',
        created_at: new Date().toISOString(),
      });
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const token = normalizeEmailOtp(code);
    if (token.length !== EMAIL_OTP_LENGTH) {
      toast({
        variant: 'destructive',
        title: 'Incomplete code',
        description: `Enter the full ${EMAIL_OTP_LENGTH}-digit code from your email.`,
      });
      return;
    }
    setIsVerifying(true);
    const result = await postAuthOtp({ action: 'verify', email, token });
    if (result.ok) {
      if (result.customToken) {
        try {
          const fbUser = await signInWithFirebaseCustomToken(result.customToken);
          await ensureFirebaseProfile(fbUser);
        } catch (err) {
          toast({
            variant: 'destructive',
            title: 'Sign-in failed',
            description: err instanceof Error ? err.message : 'Could not finish sign-in.',
          });
          setIsVerifying(false);
          return;
        }
      }
      // auth_completed is fired once by AuthMethodTracker via ?auth_method=otp
      posthog.capture(AUTH_EVENTS.OTP_VERIFIED, { from: 'login_dialog' });
      setOpen(false);
      router.push('/editor?auth_method=otp');
      return;
    }
    posthog.capture(AUTH_EVENTS.MAGIC_LINK_FAILED, {
      error: result.message,
      is_otp: true,
      from: 'login_dialog',
    });
    toast({
      variant: 'destructive',
      title: 'Invalid code',
      description: friendlyAuthError(result.message) || 'Invalid or expired code.',
    });
    setIsVerifying(false);
  };

  const handleGoogleAuth = async () => {
    setAuthError(null);
    setIsGoogleLoading(true);
    posthog.capture(AUTH_EVENTS.GOOGLE_CLICKED, { from: 'login_dialog' });
    try {
      const fbUser = await signInWithFirebaseGoogle();
      if (!fbUser) {
        // Redirect fallback started; browser is navigating to Google.
        return;
      }
      await ensureFirebaseProfile(fbUser);
      posthog.capture(AUTH_EVENTS.COMPLETED, { auth_method: 'google' });
      setOpen(false);
      router.push('/editor');
      window.addEventListener('pageshow', () => setIsGoogleLoading(false), { once: true });
    } catch (err) {
      console.error('Client-side Google Auth error:', err);
      const raw = err instanceof Error ? err.message : String(err);
      const msg = friendlyAuthError(raw);
      setAuthError(msg);
      posthog.capture(AUTH_EVENTS.GOOGLE_FAILED, { error: raw });
      toast({
        variant: 'destructive',
        title: 'Authentication Error',
        description: msg,
      });
      setIsGoogleLoading(false);
    }
  };

  const handleOpenChange = (isOpen: boolean) => {
    setOpen(isOpen);
    if (!isOpen) {
      setEmailSent(false);
      setAuthError(null);
      setEmail('');
      setCode('');
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        {trigger || <button className="underline hover:text-primary">Sign in</button>}
      </DialogTrigger>
      <DialogContent className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle className="sr-only">
            {allowSignup ? 'Create your CVin.Bio account' : 'Sign in to CVin.Bio'}
          </DialogTitle>
        </DialogHeader>

        {emailSent ? (
          <div className="grid gap-4 text-center py-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
              <Mail className="h-6 w-6 text-primary" />
            </div>
            <div className="grid gap-1">
              <h3 className="text-lg font-semibold">Check your email</h3>
              <p className="text-sm text-muted-foreground">
                Enter the {EMAIL_OTP_LENGTH}-digit code we sent to{' '}
                <span className="font-medium text-foreground break-all">{email}</span>, or open the sign-in link
                in that email.
              </p>
            </div>
            <form onSubmit={handleVerifyCode} className="grid gap-3 mt-1">
              <Input
                id="dialog-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                placeholder={'0'.repeat(EMAIL_OTP_LENGTH)}
                required
                value={code}
                onChange={(e) => setCode(normalizeEmailOtp(e.target.value))}
                className="text-center text-lg tracking-widest h-12"
                maxLength={EMAIL_OTP_LENGTH}
              />
              <Button type="submit" className="w-full" disabled={isVerifying || code.length < EMAIL_OTP_LENGTH}>
                {isVerifying ? <Icons.logo className="mr-2 h-4 w-4 animate-spin" /> : null}
                {isVerifying ? 'Verifying...' : 'Verify code'}
              </Button>
            </form>
            <button
              type="button"
              className="text-sm text-muted-foreground hover:text-primary transition-colors"
              onClick={() => {
                setEmailSent(false);
                setEmail('');
                setCode('');
              }}
            >
              Use a different email
            </button>
          </div>
        ) : (
          <div className="grid gap-4 py-2">
            {authError ? (
              <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {authError}
              </p>
            ) : null}
            <Button variant="outline" className="w-full" onClick={handleGoogleAuth} disabled={isGoogleLoading}>
              {isGoogleLoading ? <Icons.logo className="mr-2 h-4 w-4 animate-spin" /> : <GoogleIcon />}
              Continue with Google
            </Button>

            <div className="relative">
              <div className="absolute inset-0 flex items-center">
                <span className="w-full border-t" />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-background px-2 text-muted-foreground">Or use email</span>
              </div>
            </div>

            <form onSubmit={handleSendEmail} className="grid gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="dialog-email" className="text-xs">
                  Email
                </Label>
                <Input
                  id="dialog-email"
                  type="email"
                  placeholder="you@example.com"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="h-9"
                />
              </div>
              <Button type="submit" className="w-full" disabled={isLoading}>
                {isLoading ? 'Sending...' : 'Email me a code'}
              </Button>
            </form>

            <p className="text-xs text-center text-muted-foreground">
              No password. Code + one-tap link in the email.
            </p>

            <p className="text-[11px] text-center text-muted-foreground px-2">
              By continuing, you agree to our{' '}
              <a href="/terms" target="_blank" className="underline hover:text-foreground">
                terms
              </a>
              .
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
