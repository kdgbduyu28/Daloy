import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, type ReactNode } from "react";
import { ApiError, api, isWaking, post } from "../api/client";
import type { Me, Role } from "../api/types";

interface AuthValue {
  me: Me | null;
  loading: boolean;
  /** The API did not answer (Render cold start); the query keeps retrying. */
  waking: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signInDemo: (role: Role) => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

async function fetchMe(): Promise<Me | null> {
  try {
    return await api<Me>("/auth/me");
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export function AuthProvider({ children, wakeRetryMs = 3000 }: { children: ReactNode; wakeRetryMs?: number }) {
  const qc = useQueryClient();
  const { data, isLoading, failureReason } = useQuery({
    queryKey: ["me"],
    queryFn: fetchMe,
    staleTime: 60_000,
    // A Render free instance takes up to a minute to wake: keep asking while it does.
    retry: (count, err) => isWaking(err) && count < 40,
    retryDelay: wakeRetryMs,
  });

  const refresh = useCallback(async () => {
    qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    await qc.invalidateQueries({ queryKey: ["me"] });
  }, [qc]);

  const value: AuthValue = {
    me: data ?? null,
    loading: isLoading,
    waking: isLoading && isWaking(failureReason),
    signIn: async (email, password) => {
      await post("/auth/login", { email, password });
      await refresh();
    },
    signInDemo: async (role) => {
      await post("/auth/demo", { role });
      await refresh();
    },
    signOut: async () => {
      await post("/auth/logout").catch(() => undefined);
      qc.setQueryData(["me"], null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] !== "me" });
    },
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
