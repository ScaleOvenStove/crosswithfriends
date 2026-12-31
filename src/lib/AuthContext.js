import {createContext, useState, useEffect, useCallback, useRef} from 'react';
import {refreshAccessToken, logout as apiLogout, getMe, linkIdentity, updatePreferences} from '../api/auth';
import {setSocketAuthToken, markSocketAuthReady} from '../sockets/getSocket';
import getLocalId from '../localAuth';

const AuthContext = createContext({});

// Refresh this long before the access token runs out.
const REFRESH_MARGIN_MS = 60 * 1000;
// Used when a token's lifetime can't be read: the server issues 15-minute tokens.
const FALLBACK_LIFETIME_MS = 15 * 60 * 1000;

// How long a JWT is good for (exp - iat, in ms), read without verifying it;
// the server verifies. Both claims come from the server's clock, so this holds
// however far the device's clock is off, where comparing exp with Date.now()
// would not. Returns null for anything that isn't a readable JWT.
export function tokenLifetimeMs(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const {exp, iat} = JSON.parse(atob(payload));
    return typeof exp === 'number' && typeof iat === 'number' && exp > iat ? (exp - iat) * 1000 : null;
  } catch {
    return null;
  }
}

// Maps server preference keys to localStorage keys
const PREF_STORAGE_MAP = {
  vimMode: {key: 'vim-mode', type: 'json', default: false},
  skipFilledSquares: {key: 'skip-filled-squares', type: 'json', default: true},
  autoAdvanceCursor: {key: 'auto-advance-cursor', type: 'json', default: true},
  showProgress: {key: 'show-progress', type: 'json', default: true},
  darkMode: {key: 'dark_mode_preference', type: 'string', default: '0'},
  colorAttribution: {key: null, type: 'json', default: false},
  subtleColors: {key: 'subtle-colors', type: 'json', default: false},
  sound: {key: 'sound', type: 'json', default: true},
  zenMode: {key: 'zen-mode', type: 'json', default: false},
};

function readLocalStoragePrefs() {
  const prefs = {};
  for (const [prefKey, {key, type, default: defaultVal}] of Object.entries(PREF_STORAGE_MAP)) {
    if (!key) continue;
    try {
      const stored = localStorage.getItem(key);
      if (stored != null) {
        prefs[prefKey] = type === 'json' ? JSON.parse(stored) : stored;
      } else {
        prefs[prefKey] = defaultVal;
      }
    } catch {
      prefs[prefKey] = defaultVal;
    }
  }
  return prefs;
}

function writeLocalStoragePrefs(prefs) {
  for (const [prefKey, value] of Object.entries(prefs)) {
    const mapping = PREF_STORAGE_MAP[prefKey];
    if (!mapping?.key) continue;
    try {
      localStorage.setItem(mapping.key, mapping.type === 'json' ? JSON.stringify(value) : value);
    } catch {
      // localStorage may be unavailable
    }
  }
}

function syncPreferences(serverPrefs, accessTokenValue) {
  const hasServerPrefs = serverPrefs && Object.keys(serverPrefs).length > 0;

  if (hasServerPrefs) {
    // Server wins — write server values to localStorage
    writeLocalStoragePrefs(serverPrefs);
    return serverPrefs;
  }

  // Server empty — seed from localStorage
  const localPrefs = readLocalStoragePrefs();
  updatePreferences(accessTokenValue, localPrefs).catch(() => {});
  return localPrefs;
}

export function AuthProvider({children}) {
  const [user, setUser] = useState(null);
  const [accessToken, setAccessToken] = useState(null);
  const [loading, setLoading] = useState(true);
  const [preferences, setPreferences] = useState(readLocalStoragePrefs);
  const refreshTimerRef = useRef(null);
  const debounceTimerRef = useRef(null);
  const pendingPrefsRef = useRef({});
  const accessTokenRef = useRef(accessToken);
  const refreshInFlightRef = useRef(null);
  const tokenDeadlineRef = useRef(null);

  // Keep ref in sync so debounced callbacks use the latest token
  useEffect(() => {
    accessTokenRef.current = accessToken;
  }, [accessToken]);

  // Sync auth token to socket connection
  useEffect(() => {
    setSocketAuthToken(accessToken);
  }, [accessToken]);

  // On mount, try to restore session via refresh token
  useEffect(() => {
    (async () => {
      try {
        const result = await refreshAccessToken();
        if (result) {
          // Hand the socket its token now rather than in the effect after the
          // next render, so the first connection opens as this user.
          setSocketAuthToken(result.accessToken);
          markSocketAuthReady();
          setAccessToken(result.accessToken);
          const me = await getMe(result.accessToken);
          if (me) {
            setUser(me);
            const resolved = syncPreferences(me.preferences, result.accessToken);
            setPreferences(resolved);
            // Auto-link the current dfac-id to the account (fire-and-forget, don't block page load)
            linkIdentity(result.accessToken, getLocalId()).catch(() => {});
          }
        }
      } catch (_e) {
        // No valid session, stay as guest
      } finally {
        markSocketAuthReady();
        setLoading(false);
      }
    })();
  }, []);

  // Gets a new access token, sharing one request between every caller that
  // asks while it is in flight: the refresh token rotates on each use, so two
  // parallel refreshes would race. Resolves to the new token, or null if the
  // session could not be refreshed.
  const refreshSession = useCallback(() => {
    if (!refreshInFlightRef.current) {
      refreshInFlightRef.current = refreshAccessToken()
        .then((result) => {
          if (!result) return null;
          accessTokenRef.current = result.accessToken;
          setAccessToken(result.accessToken);
          return result.accessToken;
        })
        .catch(() => null)
        .finally(() => {
          refreshInFlightRef.current = null;
        });
    }
    return refreshInFlightRef.current;
  }, []);

  // Refresh shortly before the access token expires. The deadline is kept in
  // this device's own clock: when the token arrived plus its lifetime.
  useEffect(() => {
    if (accessToken) {
      const lifetime = tokenLifetimeMs(accessToken) ?? FALLBACK_LIFETIME_MS;
      tokenDeadlineRef.current = Date.now() + lifetime;
      refreshTimerRef.current = setTimeout(refreshSession, Math.max(0, lifetime - REFRESH_MARGIN_MS));
    } else {
      tokenDeadlineRef.current = null;
    }
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [accessToken, refreshSession]);

  // Timers don't run while a phone sleeps or a tab sits in the background, so
  // the one above can fire long after the token died. When the page comes
  // back, refresh at once if the token has expired or is about to.
  useEffect(() => {
    const refreshIfStale = () => {
      if (document.visibilityState === 'hidden') return;
      const deadline = tokenDeadlineRef.current;
      if (accessTokenRef.current && deadline && deadline - Date.now() < REFRESH_MARGIN_MS) refreshSession();
    };
    document.addEventListener('visibilitychange', refreshIfStale);
    window.addEventListener('pageshow', refreshIfStale);
    window.addEventListener('focus', refreshIfStale);
    window.addEventListener('online', refreshIfStale);
    return () => {
      document.removeEventListener('visibilitychange', refreshIfStale);
      window.removeEventListener('pageshow', refreshIfStale);
      window.removeEventListener('focus', refreshIfStale);
      window.removeEventListener('online', refreshIfStale);
    };
  }, [refreshSession]);

  const handleLoginSuccess = useCallback(async (tokens) => {
    setAccessToken(tokens.accessToken);
    setUser(tokens.user);
    const resolved = syncPreferences(tokens.user?.preferences, tokens.accessToken);
    setPreferences(resolved);
    // Link current dfac-id to the newly logged-in account (fire-and-forget)
    linkIdentity(tokens.accessToken, getLocalId()).catch(() => {});
  }, []);

  const handleLogout = useCallback(async () => {
    await apiLogout();
    setAccessToken(null);
    setUser(null);
    setPreferences(readLocalStoragePrefs());
  }, []);

  const refreshUser = useCallback(async () => {
    if (!accessToken) return;
    const me = await getMe(accessToken);
    if (me) setUser(me);
  }, [accessToken]);

  const savePreference = useCallback((key, value) => {
    // Update localStorage immediately
    const mapping = PREF_STORAGE_MAP[key];
    if (mapping?.key) {
      try {
        localStorage.setItem(mapping.key, mapping.type === 'json' ? JSON.stringify(value) : value);
      } catch {
        // localStorage may be unavailable
      }
    }

    // Update local state
    setPreferences((prev) => ({...prev, [key]: value}));

    // Debounced server write for authenticated users
    if (!accessTokenRef.current) return;
    pendingPrefsRef.current[key] = value;
    if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = setTimeout(() => {
      const pending = {...pendingPrefsRef.current};
      pendingPrefsRef.current = {};
      if (accessTokenRef.current) {
        updatePreferences(accessTokenRef.current, pending).catch(() => {});
      }
    }, 500);
  }, []);

  const value = {
    user,
    accessToken,
    isAuthenticated: !!user,
    loading,
    handleLoginSuccess,
    handleLogout,
    refreshUser,
    refreshSession,
    preferences,
    savePreference,
  };

  return <AuthContext value={value}>{children}</AuthContext>;
}

export default AuthContext;
