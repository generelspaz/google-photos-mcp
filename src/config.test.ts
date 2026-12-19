import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_SCOPES, loadConfig } from "./config.ts";
import { scrubSecretEnv } from "./process-env.ts";
import { createTokenStore } from "./token-store.ts";

test("loadConfig loads credentials from env vars and ignores unexpanded placeholders", () => {
  const cfg = loadConfig({
    GOOGLE_PHOTOS_CLIENT_ID: "cid-123.apps.googleusercontent.com",
    GOOGLE_PHOTOS_CLIENT_SECRET: "csec-xyz",
    GOOGLE_PHOTOS_OAUTH_PORT: "9123",
    GOOGLE_PHOTOS_TOKEN_FILE: "${GOOGLE_PHOTOS_TOKEN_FILE}",
  });
  assert.equal(cfg.clientCredentials?.clientId, "cid-123.apps.googleusercontent.com");
  assert.equal(cfg.clientCredentials?.clientSecret, "csec-xyz");
  assert.equal(cfg.clientCredentials?.source, "env");
  assert.equal(cfg.oauthPort, 9123);
  assert.equal(cfg.scopes.length, DEFAULT_SCOPES.length);
  assert.ok(cfg.tokenFile.endsWith("/.config/google-photos-mcp/tokens.json"));
});

test("loadConfig loads credentials from standard Google Cloud Desktop client_secret JSON file", () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-cfg-"));
  try {
    const jsonPath = join(dir, "client_secret.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        installed: {
          client_id: "json-client-id.apps.googleusercontent.com",
          client_secret: "json-secret",
        },
      }),
    );
    const cfg = loadConfig({
      GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE: jsonPath,
    });
    assert.equal(cfg.clientCredentials?.clientId, "json-client-id.apps.googleusercontent.com");
    assert.equal(cfg.clientCredentials?.clientSecret, "json-secret");
    assert.equal(cfg.clientCredentials?.source, "json_file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scrubSecretEnv removes all Google Photos secret env vars", () => {
  const env: NodeJS.ProcessEnv = {
    GOOGLE_PHOTOS_CLIENT_ID: "a",
    GOOGLE_PHOTOS_CLIENT_SECRET: "b",
    GOOGLE_PHOTOS_CLIENT_ID_FILE: "/tmp/a",
    GOOGLE_PHOTOS_CLIENT_SECRET_FILE: "/tmp/b",
    GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE: "/tmp/c.json",
    UNRELATED_VAR: "keep",
  };
  scrubSecretEnv(env);
  assert.equal(env.GOOGLE_PHOTOS_CLIENT_ID, undefined);
  assert.equal(env.GOOGLE_PHOTOS_CLIENT_SECRET, undefined);
  assert.equal(env.GOOGLE_PHOTOS_CLIENT_ID_FILE, undefined);
  assert.equal(env.GOOGLE_PHOTOS_CLIENT_SECRET_FILE, undefined);
  assert.equal(env.GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE, undefined);
  assert.equal(env.UNRELATED_VAR, "keep");
});

test("tokenStore creates mode-700 parent dir and mode-600 token file", () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-tok-"));
  try {
    const tokenPath = join(dir, "nested-secrets", "tokens.json");
    const store = createTokenStore(tokenPath);
    assert.equal(store.load(), null);

    store.save({
      access_token: "at-1",
      refresh_token: "rt-1",
      expiry_date: 1_900_000_000_000,
      scope: DEFAULT_SCOPES.join(" "),
    });

    const dirMode = statSync(join(dir, "nested-secrets")).mode & 0o777;
    const fileMode = statSync(tokenPath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    const loaded = store.load();
    assert.equal(loaded?.access_token, "at-1");
    assert.equal(loaded?.refresh_token, "rt-1");
    assert.equal(loaded?.expiry_date, 1_900_000_000_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
