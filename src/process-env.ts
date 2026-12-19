const SECRET_ENV_VARS = [
  "GOOGLE_PHOTOS_CLIENT_ID",
  "GOOGLE_PHOTOS_CLIENT_SECRET",
  "GOOGLE_PHOTOS_CLIENT_ID_FILE",
  "GOOGLE_PHOTOS_CLIENT_SECRET_FILE",
  "GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE",
] as const;

export function scrubSecretEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of SECRET_ENV_VARS) {
    delete env[key];
  }
}
