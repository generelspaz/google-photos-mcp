import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const DEFAULT_TOKEN_FILE = join(homedir(), ".config", "google-photos-mcp", "tokens.json");
export const DEFAULT_DOWNLOAD_DIR = join(homedir(), ".local", "share", "google-photos-mcp", "downloads");
export const DEFAULT_OAUTH_PORT = 8765;

export const DEFAULT_SCOPES = [
  "https://www.googleapis.com/auth/photospicker.mediaitems.readonly",
  "https://www.googleapis.com/auth/photoslibrary.appendonly",
  "https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata",
  "https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata",
] as const;

export type OAuthClientCredentials = {
  clientId: string;
  clientSecret: string;
  source: "env" | "json_file";
};

export type PluginConfig = {
  clientCredentials: OAuthClientCredentials | null;
  tokenFile: string;
  downloadDir: string;
  oauthPort: number;
  scopes: string[];
  configWarning?: string;
};

function cleanEnvValue(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^\$\{[A-Z0-9_]+\}$/.test(trimmed)) return undefined;
  return trimmed;
}

function readSecretFromFile(filePath: string | undefined): string | undefined {
  const cleaned = cleanEnvValue(filePath);
  if (!cleaned || !existsSync(cleaned)) return undefined;
  const content = readFileSync(cleaned, "utf8").trim();
  return content || undefined;
}

type GoogleClientSecretJson = {
  installed?: { client_id?: string; client_secret?: string };
  web?: { client_id?: string; client_secret?: string };
};

function loadClientSecretJson(
  filePath: string,
): { credentials: OAuthClientCredentials | null; warning?: string } {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    return {
      credentials: null,
      warning: `GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE not found at ${resolved}`,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(resolved, "utf8")) as GoogleClientSecretJson;
    const block = parsed.installed ?? parsed.web;
    const clientId = block?.client_id?.trim();
    const clientSecret = block?.client_secret?.trim();
    if (!clientId || !clientSecret) {
      return {
        credentials: null,
        warning: `OAuth JSON file at ${resolved} is missing installed/web client_id or client_secret`,
      };
    }
    return {
      credentials: { clientId, clientSecret, source: "json_file" },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "invalid JSON";
    return {
      credentials: null,
      warning: `Failed to parse GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE: ${msg}`,
    };
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PluginConfig {
  const tokenFile = resolve(cleanEnvValue(env.GOOGLE_PHOTOS_TOKEN_FILE) ?? DEFAULT_TOKEN_FILE);
  const downloadDir = resolve(cleanEnvValue(env.GOOGLE_PHOTOS_DOWNLOAD_DIR) ?? DEFAULT_DOWNLOAD_DIR);

  const rawPort = cleanEnvValue(env.GOOGLE_PHOTOS_OAUTH_PORT);
  let oauthPort = DEFAULT_OAUTH_PORT;
  if (rawPort) {
    const parsed = Number(rawPort);
    if (Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65535) {
      oauthPort = parsed;
    }
  }

  const clientId =
    cleanEnvValue(env.GOOGLE_PHOTOS_CLIENT_ID) ??
    readSecretFromFile(env.GOOGLE_PHOTOS_CLIENT_ID_FILE);
  const clientSecret =
    cleanEnvValue(env.GOOGLE_PHOTOS_CLIENT_SECRET) ??
    readSecretFromFile(env.GOOGLE_PHOTOS_CLIENT_SECRET_FILE);

  let clientCredentials: OAuthClientCredentials | null = null;
  let configWarning: string | undefined;

  if (clientId && clientSecret) {
    clientCredentials = { clientId, clientSecret, source: "env" };
  } else {
    const jsonFile = cleanEnvValue(env.GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE);
    if (jsonFile) {
      const loaded = loadClientSecretJson(jsonFile);
      clientCredentials = loaded.credentials;
      configWarning = loaded.warning;
    } else if (clientId || clientSecret) {
      configWarning =
        "Both GOOGLE_PHOTOS_CLIENT_ID and GOOGLE_PHOTOS_CLIENT_SECRET must be set (or provide GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE).";
    }
  }

  return {
    clientCredentials,
    tokenFile,
    downloadDir,
    oauthPort,
    scopes: [...DEFAULT_SCOPES],
    ...(configWarning ? { configWarning } : {}),
  };
}
