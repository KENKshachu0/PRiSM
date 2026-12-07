import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { PageAccountMenu } from "@prism/page-protocol";
import { Api, ApiError, invalidatePlayerReads, type User } from "../api";

export type AuthCheckOutcome =
  | { status: "authenticated"; user: User }
  | { status: "unauthenticated" }
  | { status: "error"; error: unknown };

export function isTransientAuthError(error: unknown): boolean {
  if (error instanceof ApiError) {
    return error.status >= 500 || error.status === 429 || error.status === 408;
  }
  return true;
}

export async function resolveAuthCheck(
  fetchMe: () => Promise<{ user: User | null }>,
  options: { retryDelaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> } = {},
): Promise<AuthCheckOutcome> {
  const retryDelaysMs = options.retryDelaysMs ?? [400, 1200];
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let attempt = 0;
  while (true) {
    try {
      const result = await fetchMe();
      return result.user
        ? { status: "authenticated", user: result.user }
        : { status: "unauthenticated" };
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        return { status: "unauthenticated" };
      }
      if (attempt < retryDelaysMs.length && isTransientAuthError(error)) {
        await sleep(retryDelaysMs[attempt]!);
        attempt += 1;
        continue;
      }
      return { status: "error", error };
    }
  }
}

type AuthContextValue = {
  user: User | null;
  loading: boolean;
  authError: string | null;
  billingActive: boolean;
  setBillingActive: (code: string, active: boolean) => void;
  accountMenu: PageAccountMenu | null;
  setAccountMenu: (code: string, menu: PageAccountMenu | null) => void;
  activeShop: string;
  setActiveShop: (code: string) => void;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [activeShop, updateShop] = useState("");
  const [visit, setVisit] = useState({ shop: "", user: "", active: false });
  const setBillingActive = useCallback((code: string, active: boolean) => {
    setVisit({ shop: code, user: user?.id ?? "", active });
  }, [user?.id]);
  const [menuState, setMenuState] = useState<{ shop: string; user: string; menu: PageAccountMenu | null }>({
    shop: "",
    user: "",
    menu: null,
  });
  const setAccountMenu = useCallback((code: string, menu: PageAccountMenu | null) => {
    setMenuState({ shop: code, user: user?.id ?? "", menu });
  }, [user?.id]);
  const setActiveShop = useCallback((code: string) => {
    updateShop(code);
    if (!code) {
      setVisit({ shop: "", user: "", active: false });
      setMenuState({ shop: "", user: "", menu: null });
    }
  }, []);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    invalidatePlayerReads();
    setAuthError(null);
    const outcome = await resolveAuthCheck(Api.me);
    if (outcome.status === "authenticated") {
      sessionStorage.setItem("prism.user", outcome.user.id);
      setUser(outcome.user);
      setAuthError(null);
      return;
    }
    if (outcome.status === "unauthenticated") {
      sessionStorage.setItem("prism.user", "");
      setUser(null);
      setAuthError(null);
      return;
    }
    // Transient server/network failure: never clear an existing session or pretend
    // the user is logged out.
    setAuthError(
      outcome.error instanceof Error ? outcome.error.message : "暂时无法验证登录状态",
    );
  }, []);

  useEffect(() => {
    void refresh().finally(() => setLoading(false));
  }, [refresh]);

  const value = useMemo(
    () => ({
      user,
      loading,
      authError,
      billingActive: Boolean(activeShop) && visit.active && visit.shop === activeShop && visit.user === user?.id,
      setBillingActive,
      accountMenu: activeShop && menuState.shop === activeShop && menuState.user === (user?.id ?? "") ? menuState.menu : null,
      setAccountMenu,
      activeShop,
      setActiveShop,
      refresh,
      logout: async () => {
        await Api.logout();
        setUser(null);
        setAuthError(null);
        setActiveShop("");
      },
    }),
    [user, loading, authError, activeShop, visit, setBillingActive, menuState, setAccountMenu, setActiveShop, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider");
  return value;
}
