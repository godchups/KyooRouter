import { createContext, useContext } from 'react';

export interface AuthUser {
  id: string;
  email: string;
  role: 'admin' | 'member';
  disabledAt?: string | null;
  createdAt?: string;
}

export interface AuthContextValue {
  user: AuthUser | null;
  needsSetup: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
  setUser: (user: AuthUser | null) => void;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthContext.Provider');
  return context;
}
