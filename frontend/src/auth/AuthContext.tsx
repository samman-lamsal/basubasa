import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { refreshSession, tokens } from '../api/client';
import { auth } from '../api/endpoints';
import type { Account } from '../api/types';

interface AuthState {
  account: Account | null; ready: boolean;
  login(email: string, password: string): Promise<Account>;
  logout(): Promise<void>;
  /** Server says re-authentication is required (password change, deletion, logout-all). */
  forceSignedOut(): void;
  /** Re-read the signed-in account (e.g. after age confirmation). */
  refresh(): Promise<void>;
}
const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [ready, setReady] = useState(false);
  const qc = useQueryClient();

  useEffect(() => {
    let live = true;
    (async () => {
      if (tokens.refreshToken() && await refreshSession()) {
        try { const { account } = await auth.me(); if (live) setAccount(account); } catch { tokens.clear(); }
      }
      if (live) setReady(true);
    })();
    const off = tokens.onChange(signedIn => {
      if (!signedIn) { setAccount(null); qc.clear(); return; }
      // Signed in from another tab: load the account here too.
      auth.me().then(r => { setAccount(r.account); qc.clear(); }).catch(() => {});
    });
    return () => { live = false; off(); };
  }, [qc]);

  const login = useCallback(async (email: string, password: string) => {
    const r = await auth.login(email.trim(), password);
    tokens.set(r.accessToken, r.refreshToken);
    // The login response has no profile; /auth/me (D30) adds the caller's own username/display name.
    let account = r.account;
    try { account = (await auth.me()).account; } catch { /* fall back to the login account */ }
    setAccount(account); qc.clear();
    return account;
  }, [qc]);

  const logout = useCallback(async () => {
    const rt = tokens.refreshToken();
    try { if (rt) await auth.logout(rt); } catch { /* token may already be revoked */ }
    tokens.clear();
  }, []);

  const forceSignedOut = useCallback(() => tokens.clear(), []);
  // D33: re-read /auth/me after the user confirms their age (ageStatus changes server-side).
  const refresh = useCallback(async () => { const { account } = await auth.me(); setAccount(account); qc.clear(); }, [qc]);
  const value = useMemo(() => ({ account, ready, login, logout, forceSignedOut, refresh }), [account, ready, login, logout, forceSignedOut, refresh]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}
