import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import type { PluginConfig } from "./config.ts";
import { createKeyedMutex } from "./mutex.ts";
import { createTokenStore, type StoredTokens, type TokenStore } from "./token-store.ts";

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const REFRESH_BUFFER_MS = 60_000;
const CALLBACK_TIMEOUT_MS = 5 * 60_000;

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

type PendingAuth = {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  scopes: string[];
  createdAt: number;
};

export type AuthStatusResult = {
  hasClientCredentials: boolean;
  clientCredentialsSource: "env" | "json_file" | null;
  hasTokens: boolean;
  hasRefreshToken: boolean;
  tokenExpired: boolean | null;
  expiresAt: string | null;
  scopes: string[];
  tokenFile: string;
  ready: boolean;
  configWarning?: string;
  note: string;
};

export type AuthStartOptions = {
  port?: number;
  startCallbackServer?: boolean;
  scopes?: string[];
};

export type AuthStartResult = {
  authUrl: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  callbackServerListening: boolean;
  callbackServerNote?: string;
  instructions: string;
};

export type AuthCompleteInput = {
  code?: string;
  redirectUrl?: string;
  state?: string;
};

export type AuthCompleteResult = {
  authenticated: true;
  expiresAt: string;
  hasRefreshToken: boolean;
  scopes: string[];
  tokenFile: string;
};

export type OAuthManager = {
  getStatus: () => AuthStatusResult;
  startAuth: (options?: AuthStartOptions) => Promise<AuthStartResult>;
  completeAuth: (input: AuthCompleteInput) => Promise<AuthCompleteResult>;
  getValidAccessToken: () => Promise<string>;
  closeCallbackServer: () => Promise<void>;
};

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

function parseScopes(scopeStr: string | undefined): string[] {
  if (!scopeStr) return [];
  return scopeStr
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

type GoogleTokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
};

export function createOAuthManager(
  config: PluginConfig,
  deps: {
    tokenStore?: TokenStore;
    fetchFn?: FetchLike;
    nowFn?: () => number;
    tokenEndpoint?: string;
  } = {},
): OAuthManager {
  const tokenStore = deps.tokenStore ?? createTokenStore(config.tokenFile);
  const fetchFn: FetchLike = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const nowFn = deps.nowFn ?? (() => Date.now());
  const tokenEndpoint = deps.tokenEndpoint ?? GOOGLE_TOKEN_ENDPOINT;
  const mutex = createKeyedMutex();

  let pendingAuth: PendingAuth | null = null;
  let callbackServer: HttpServer | null = null;
  let callbackTimer: ReturnType<typeof setTimeout> | null = null;

  async function closeCallbackServer(): Promise<void> {
    if (callbackTimer) {
      clearTimeout(callbackTimer);
      callbackTimer = null;
    }
    const srv = callbackServer;
    callbackServer = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeIdleConnections?.();
    });
  }

  function requireClientCredentials() {
    if (!config.clientCredentials) {
      const hint = config.configWarning ? ` (${config.configWarning})` : "";
      throw new Error(
        `Google Photos OAuth client credentials are not configured${hint}. Set GOOGLE_PHOTOS_CLIENT_ID and GOOGLE_PHOTOS_CLIENT_SECRET (or GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE) and restart the MCP server.`,
      );
    }
    return config.clientCredentials;
  }

  function getStatus(): AuthStatusResult {
    const tokens = tokenStore.load();
    const now = nowFn();
    const hasClientCredentials = config.clientCredentials !== null;
    const hasTokens = tokens !== null;
    const hasRefreshToken = Boolean(tokens?.refresh_token);
    const tokenExpired = tokens ? tokens.expiry_date <= now + REFRESH_BUFFER_MS : null;
    const expiresAt = tokens ? new Date(tokens.expiry_date).toISOString() : null;
    const scopes = parseScopes(tokens?.scope);
    const ready = hasClientCredentials && hasTokens && (!tokenExpired || hasRefreshToken);

    let note: string;
    if (!hasClientCredentials) {
      note =
        "Missing OAuth client credentials. Configure GOOGLE_PHOTOS_CLIENT_ID + GOOGLE_PHOTOS_CLIENT_SECRET or GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE.";
    } else if (!hasTokens) {
      note = "OAuth client credentials loaded, but no tokens stored yet. Call photos_auth_start to authorize.";
    } else if (tokenExpired && !hasRefreshToken) {
      note = "Access token is expired and no refresh token is stored. Re-authorize with photos_auth_start.";
    } else if (tokenExpired && hasRefreshToken) {
      note = "Access token is expired but a refresh token is available; it will auto-refresh on the next API call.";
    } else {
      note = "Ready for Google Photos Picker API and Library API calls.";
    }

    return {
      hasClientCredentials,
      clientCredentialsSource: config.clientCredentials?.source ?? null,
      hasTokens,
      hasRefreshToken,
      tokenExpired,
      expiresAt,
      scopes,
      tokenFile: tokenStore.filePath,
      ready,
      ...(config.configWarning ? { configWarning: config.configWarning } : {}),
      note,
    };
  }

  async function exchangeAndSave(input: AuthCompleteInput): Promise<AuthCompleteResult> {
    const creds = requireClientCredentials();
    if (!pendingAuth) {
      throw new Error("No pending OAuth authorization session. Call photos_auth_start first.");
    }

    let code = input.code?.trim();
    let returnedState = input.state?.trim();

    if (input.redirectUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(input.redirectUrl.trim());
      } catch {
        throw new Error("Invalid redirectUrl. Paste the full http://127.0.0.1:.../oauth2callback?... URL.");
      }
      const errParam = parsedUrl.searchParams.get("error");
      if (errParam) {
        const desc = parsedUrl.searchParams.get("error_description");
        throw new Error(`Google OAuth returned error '${errParam}'${desc ? `: ${desc}` : ""}.`);
      }
      code = parsedUrl.searchParams.get("code")?.trim() ?? code;
      returnedState = parsedUrl.searchParams.get("state")?.trim() ?? returnedState;
    }

    if (!code) {
      throw new Error("Provide either 'code' or 'redirectUrl' containing the OAuth authorization code.");
    }

    if (!returnedState) {
      throw new Error(
        "OAuth state is missing or empty. photos_auth_complete requires the state from the pending session: pass the full redirect URL (including ?state=...&code=...) as redirectUrl, or pass code together with state. Re-run photos_auth_start if you no longer have the state.",
      );
    }

    if (returnedState !== pendingAuth.state) {
      throw new Error("OAuth state mismatch. Re-run photos_auth_start and complete with the matching redirect URL.");
    }

    const body = new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      code,
      code_verifier: pendingAuth.codeVerifier,
      redirect_uri: pendingAuth.redirectUri,
      grant_type: "authorization_code",
    });

    const resp = await fetchFn(tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    const payload = (await resp.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!resp.ok || !payload.access_token) {
      const detail = payload.error_description || payload.error || `HTTP ${resp.status}`;
      throw new Error(`Failed to exchange OAuth authorization code: ${detail}`);
    }

    const existing = tokenStore.load();
    const expiresInSec = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
    const stored: StoredTokens = {
      access_token: payload.access_token,
      refresh_token: payload.refresh_token || existing?.refresh_token,
      expiry_date: nowFn() + expiresInSec * 1000,
      scope: payload.scope || pendingAuth.scopes.join(" "),
      token_type: payload.token_type || "Bearer",
    };

    tokenStore.save(stored);
    pendingAuth = null;

    return {
      authenticated: true,
      expiresAt: new Date(stored.expiry_date).toISOString(),
      hasRefreshToken: Boolean(stored.refresh_token),
      scopes: parseScopes(stored.scope),
      tokenFile: tokenStore.filePath,
    };
  }

  async function completeAuth(input: AuthCompleteInput): Promise<AuthCompleteResult> {
    const result = await exchangeAndSave(input);
    await closeCallbackServer();
    return result;
  }

  async function startAuth(options: AuthStartOptions = {}): Promise<AuthStartResult> {
    const creds = requireClientCredentials();
    await closeCallbackServer();

    const port = options.port ?? config.oauthPort;
    const scopes = options.scopes?.length ? options.scopes : config.scopes;
    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = randomBytes(24).toString("base64url");
    const shouldStartServer = options.startCallbackServer ?? true;

    let actualPort = port;
    let callbackServerListening = false;
    let callbackServerNote: string | undefined;

    if (shouldStartServer) {
      try {
        const srv = createServer((req, res) => {
          const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
          if (reqUrl.pathname !== "/oauth2callback") {
            res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("Not found");
            return;
          }
          void exchangeAndSave({ redirectUrl: reqUrl.toString() })
            .then(() => {
              res.writeHead(200, {
                "Content-Type": "text/html; charset=utf-8",
                Connection: "close",
              });
              res.end(
                "<!doctype html><html><body><h2>Google Photos connected</h2><p>You can close this tab and return to Grok Bot.</p></body></html>",
                () => {
                  void closeCallbackServer();
                },
              );
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : "Authorization failed";
              res.writeHead(400, {
                "Content-Type": "text/html; charset=utf-8",
                Connection: "close",
              });
              res.end(
                `<!doctype html><html><body><h2>Authorization failed</h2><p>${msg.replace(/[<>&]/g, "")}</p></body></html>`,
              );
            });
        });

        await new Promise<void>((resolve, reject) => {
          srv.once("error", reject);
          srv.listen(port, "127.0.0.1", () => {
            srv.removeListener("error", reject);
            const addr = srv.address();
            if (addr && typeof addr === "object") {
              actualPort = addr.port;
            }
            resolve();
          });
        });

        srv.unref();
        callbackServer = srv;
        callbackServerListening = true;
        callbackTimer = setTimeout(() => {
          void closeCallbackServer();
        }, CALLBACK_TIMEOUT_MS);
        callbackTimer.unref();
      } catch (err) {
        callbackServerListening = false;
        callbackServerNote = `Could not bind 127.0.0.1:${port} (${err instanceof Error ? err.message : "bind error"}); use manual redirect URL paste with photos_auth_complete.`;
      }
    }

    const redirectUri = `http://127.0.0.1:${actualPort}/oauth2callback`;
    pendingAuth = {
      state,
      codeVerifier,
      redirectUri,
      scopes,
      createdAt: nowFn(),
    };

    const params = new URLSearchParams({
      client_id: creds.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: scopes.join(" "),
      access_type: "offline",
      prompt: "consent",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
    });

    const authUrl = `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;

    const instructions = callbackServerListening
      ? `Open authUrl in your browser and approve access. If you are on the machine running this server, the callback to ${redirectUri} will complete automatically. If you authorize from another device, your browser will redirect to a dead ${redirectUri}?state=...&code=... page. Copy that full URL from the address bar and pass it to photos_auth_complete.`
      : `Open authUrl in your browser and approve access. After approval, copy the full ${redirectUri}?state=...&code=... URL from your browser address bar (or the 'code' query param together with the 'state' query param) and pass it to photos_auth_complete. The state is required and must match this session.`;

    return {
      authUrl,
      redirectUri,
      state,
      scopes,
      callbackServerListening,
      ...(callbackServerNote ? { callbackServerNote } : {}),
      instructions,
    };
  }

  async function getValidAccessToken(): Promise<string> {
    return mutex.run("oauth-token", async () => {
      const creds = requireClientCredentials();
      const tokens = tokenStore.load();
      if (!tokens) {
        throw new Error(
          "Google Photos is not authorized yet. Call photos_auth_start, open the authorization URL, and complete auth with photos_auth_complete.",
        );
      }

      if (tokens.expiry_date > nowFn() + REFRESH_BUFFER_MS) {
        return tokens.access_token;
      }

      if (!tokens.refresh_token) {
        throw new Error(
          "Google Photos access token expired and no refresh_token is stored. Re-authorize via photos_auth_start.",
        );
      }

      const body = new URLSearchParams({
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: tokens.refresh_token,
        grant_type: "refresh_token",
      });

      const resp = await fetchFn(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
      });

      const payload = (await resp.json().catch(() => ({}))) as GoogleTokenResponse;
      if (!resp.ok || !payload.access_token) {
        const errCode = payload.error || `HTTP ${resp.status}`;
        const hint =
          errCode === "invalid_grant" || resp.status === 400 || resp.status === 401
            ? " Note: Google Cloud OAuth apps in 'Testing' status expire refresh tokens after 7 days (or the token was revoked). Re-authorize via photos_auth_start."
            : "";
        throw new Error(`Failed to refresh Google Photos access token (${errCode}).${hint}`);
      }
      const expiresInSec = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
      const updated: StoredTokens = {
        access_token: payload.access_token,
        refresh_token: payload.refresh_token || tokens.refresh_token,
        expiry_date: nowFn() + expiresInSec * 1000,
        scope: payload.scope || tokens.scope,
        token_type: payload.token_type || tokens.token_type || "Bearer",
      };
      tokenStore.save(updated);
      return updated.access_token;
    });
  }

  return {
    getStatus,
    startAuth,
    completeAuth,
    getValidAccessToken,
    closeCallbackServer,
  };
}
