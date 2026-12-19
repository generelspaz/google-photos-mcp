import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_SCOPES, type PluginConfig } from "./config.ts";
import { createOAuthManager, type FetchLike } from "./oauth.ts";

function makeConfig(tokenFile: string): PluginConfig {
  return {
    clientCredentials: {
      clientId: "test-client-id.apps.googleusercontent.com",
      clientSecret: "test-client-secret",
      source: "env",
    },
    tokenFile,
    downloadDir: "/tmp/gp-downloads",
    oauthPort: 0,
    scopes: [...DEFAULT_SCOPES],
  };
}

test("PKCE OAuth start + complete flow exchanges code with code_verifier and saves mode-600 tokens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-oauth-"));
  const tokenFile = join(dir, "secrets", "tokens.json");
  let capturedBody: URLSearchParams | null = null;
  let now = 1_700_000_000_000;

  const mockFetch: FetchLike = async (_url, init) => {
    capturedBody = new URLSearchParams(String(init?.body ?? ""));
    return new Response(
      JSON.stringify({
        access_token: "fresh-access-token",
        refresh_token: "fresh-refresh-token",
        expires_in: 3600,
        scope: DEFAULT_SCOPES.join(" "),
        token_type: "Bearer",
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  try {
    const oauth = createOAuthManager(makeConfig(tokenFile), {
      fetchFn: mockFetch,
      nowFn: () => now,
    });

    assert.equal(oauth.getStatus().ready, false);

    const started = await oauth.startAuth({ startCallbackServer: false, port: 8765 });
    const parsed = new URL(started.authUrl);
    assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
    assert.equal(parsed.searchParams.get("access_type"), "offline");
    assert.equal(parsed.searchParams.get("prompt"), "consent");
    assert.equal(parsed.searchParams.get("redirect_uri"), "http://127.0.0.1:8765/oauth2callback");

    // Reject state mismatch
    await assert.rejects(
      () =>
        oauth.completeAuth({
          redirectUrl: "http://127.0.0.1:8765/oauth2callback?state=wrong&code=abc",
        }),
      /state mismatch/i,
    );

    // Complete with valid pasted redirect URL
    const completed = await oauth.completeAuth({
      redirectUrl: `http://127.0.0.1:8765/oauth2callback?state=${started.state}&code=auth-code-999`,
    });

    assert.equal(completed.authenticated, true);
    assert.equal(completed.hasRefreshToken, true);
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);

    // Verify PKCE code_verifier matches S256 code_challenge from authUrl
    assert.ok(capturedBody);
    const verifier = (capturedBody as URLSearchParams).get("code_verifier")!;
    const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
    assert.equal(expectedChallenge, parsed.searchParams.get("code_challenge"));
    assert.equal((capturedBody as URLSearchParams).get("code"), "auth-code-999");

    // Status never exposes token values
    const statusJson = JSON.stringify(oauth.getStatus());
    assert.ok(!statusJson.includes("fresh-access-token"));
    assert.ok(!statusJson.includes("fresh-refresh-token"));
    assert.ok(!statusJson.includes("test-client-secret"));
    assert.equal(oauth.getStatus().ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("automatic token refresh triggers within 60s buffer and surfaces Testing-mode 7-day hint on invalid_grant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-refresh-"));
  const tokenFile = join(dir, "tokens.json");
  let now = 1_700_000_000_000;
  let refreshCalls = 0;
  let shouldFailRefresh = false;

  const mockFetch: FetchLike = async (_url, init) => {
    const params = new URLSearchParams(String(init?.body ?? ""));
    const grant = params.get("grant_type");
    if (grant === "authorization_code") {
      return new Response(
        JSON.stringify({
          access_token: "token-v1",
          refresh_token: "rt-v1",
          expires_in: 120,
          scope: DEFAULT_SCOPES.join(" "),
        }),
        { status: 200 },
      );
    }
    refreshCalls++;
    if (shouldFailRefresh) {
      return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
    }
    return new Response(
      JSON.stringify({
        access_token: `token-v${refreshCalls + 1}`,
        expires_in: 3600,
      }),
      { status: 200 },
    );
  };

  try {
    const oauth = createOAuthManager(makeConfig(tokenFile), {
      fetchFn: mockFetch,
      nowFn: () => now,
    });
    const started = await oauth.startAuth({ startCallbackServer: false });
    await oauth.completeAuth({ code: "c1", state: started.state });

    // Still >60s left: no refresh
    assert.equal(await oauth.getValidAccessToken(), "token-v1");
    assert.equal(refreshCalls, 0);

    // Advance 70s -> 50s left (within 60s buffer): auto-refresh
    now += 70_000;
    assert.equal(await oauth.getValidAccessToken(), "token-v2");
    assert.equal(refreshCalls, 1);

    // Advance past expiry and simulate revoked / 7-day Testing expiry
    now += 4_000_000;
    shouldFailRefresh = true;
    await assert.rejects(
      () => oauth.getValidAccessToken(),
      /Testing.*7 days/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loopback HTTP callback server captures /oauth2callback and saves tokens automatically", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-cb-"));
  const tokenFile = join(dir, "tokens.json");

  const mockFetch: FetchLike = async () =>
    new Response(
      JSON.stringify({
        access_token: "cb-access-token",
        refresh_token: "cb-refresh-token",
        expires_in: 3600,
        scope: DEFAULT_SCOPES.join(" "),
      }),
      { status: 200 },
    );

  const oauth = createOAuthManager(makeConfig(tokenFile), { fetchFn: mockFetch });
  try {
    const started = await oauth.startAuth({ port: 0, startCallbackServer: true });
    assert.equal(started.callbackServerListening, true);
    assert.match(started.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/);

    const cbResp = await fetch(`${started.redirectUri}?state=${started.state}&code=cb-code-777`);
    assert.equal(cbResp.status, 200);
    const html = await cbResp.text();
    assert.match(html, /Google Photos connected/i);

    assert.equal(oauth.getStatus().ready, true);
    assert.equal(await oauth.getValidAccessToken(), "cb-access-token");
  } finally {
    await oauth.closeCallbackServer();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("photos_auth_complete rejects missing or empty OAuth state and keeps the pending session for a valid retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-state-"));
  const tokenFile = join(dir, "tokens.json");
  let exchangeCalls = 0;

  const mockFetch: FetchLike = async () => {
    exchangeCalls++;
    return new Response(
      JSON.stringify({
        access_token: "state-access-token",
        refresh_token: "state-refresh-token",
        expires_in: 3600,
        scope: DEFAULT_SCOPES.join(" "),
      }),
      { status: 200 },
    );
  };

  try {
    const oauth = createOAuthManager(makeConfig(tokenFile), { fetchFn: mockFetch });
    const started = await oauth.startAuth({ startCallbackServer: false, port: 8765 });

    // Bare code with no state at all
    await assert.rejects(() => oauth.completeAuth({ code: "bare-code" }), /state is missing or empty/i);
    // Bare code with an empty / whitespace-only state
    await assert.rejects(() => oauth.completeAuth({ code: "bare-code", state: "" }), /state is missing or empty/i);
    await assert.rejects(() => oauth.completeAuth({ code: "bare-code", state: "   " }), /state is missing or empty/i);
    // Pasted redirect URL with no state parameter
    await assert.rejects(
      () => oauth.completeAuth({ redirectUrl: "http://127.0.0.1:8765/oauth2callback?code=bare-code" }),
      /state is missing or empty/i,
    );
    // Pasted redirect URL with an empty state parameter
    await assert.rejects(
      () => oauth.completeAuth({ redirectUrl: "http://127.0.0.1:8765/oauth2callback?state=&code=bare-code" }),
      /state is missing or empty/i,
    );
    // Mismatched state is still rejected
    await assert.rejects(
      () => oauth.completeAuth({ code: "bare-code", state: "not-the-pending-state" }),
      /state mismatch/i,
    );

    assert.equal(exchangeCalls, 0, "No token exchange may happen for rejected completions");
    assert.equal(oauth.getStatus().hasTokens, false);

    // The pending session survives rejected attempts: code + matching explicit state succeeds
    const completed = await oauth.completeAuth({ code: "good-code", state: started.state });
    assert.equal(completed.authenticated, true);
    assert.equal(exchangeCalls, 1);
    assert.equal(oauth.getStatus().ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("photos_auth_complete accepts a pasted redirect URL whose state matches the pending session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-state-url-"));
  const tokenFile = join(dir, "tokens.json");

  const mockFetch: FetchLike = async () =>
    new Response(
      JSON.stringify({
        access_token: "url-access-token",
        refresh_token: "url-refresh-token",
        expires_in: 3600,
        scope: DEFAULT_SCOPES.join(" "),
      }),
      { status: 200 },
    );

  try {
    const oauth = createOAuthManager(makeConfig(tokenFile), { fetchFn: mockFetch });
    const started = await oauth.startAuth({ startCallbackServer: false, port: 8765 });
    const completed = await oauth.completeAuth({
      redirectUrl: `http://127.0.0.1:8765/oauth2callback?state=${started.state}&code=url-code`,
    });
    assert.equal(completed.authenticated, true);
    assert.equal(oauth.getStatus().ready, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loopback callback rejects requests with missing, empty, or mismatched state and still completes with the matching state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-cb-state-"));
  const tokenFile = join(dir, "tokens.json");
  let exchangeCalls = 0;

  const mockFetch: FetchLike = async () => {
    exchangeCalls++;
    return new Response(
      JSON.stringify({
        access_token: "cb-state-access-token",
        refresh_token: "cb-state-refresh-token",
        expires_in: 3600,
        scope: DEFAULT_SCOPES.join(" "),
      }),
      { status: 200 },
    );
  };

  const oauth = createOAuthManager(makeConfig(tokenFile), { fetchFn: mockFetch });
  try {
    const started = await oauth.startAuth({ port: 0, startCallbackServer: true });
    assert.equal(started.callbackServerListening, true);

    for (const query of ["?code=cb-code", "?state=&code=cb-code", "?state=wrong-state&code=cb-code"]) {
      const resp = await fetch(`${started.redirectUri}${query}`);
      assert.equal(resp.status, 400, `Expected rejection for callback ${query}`);
      const html = await resp.text();
      assert.match(html, /Authorization failed/i);
      assert.match(html, /state/i);
    }
    assert.equal(exchangeCalls, 0, "No token exchange may happen for rejected callbacks");
    assert.equal(oauth.getStatus().hasTokens, false);

    const ok = await fetch(`${started.redirectUri}?state=${started.state}&code=cb-code`);
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /Google Photos connected/i);
    assert.equal(exchangeCalls, 1);
    assert.equal(oauth.getStatus().ready, true);
  } finally {
    await oauth.closeCallbackServer();
    rmSync(dir, { recursive: true, force: true });
  }
});
