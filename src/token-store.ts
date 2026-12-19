import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export type StoredTokens = {
  access_token: string;
  refresh_token?: string;
  expiry_date: number;
  scope?: string;
  token_type?: string;
};

export type TokenStore = {
  readonly filePath: string;
  load: () => StoredTokens | null;
  save: (tokens: StoredTokens) => void;
};

export function createTokenStore(filePath: string): TokenStore {
  return {
    filePath,

    load(): StoredTokens | null {
      if (!existsSync(filePath)) return null;
      try {
        const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<StoredTokens>;
        if (typeof raw.access_token !== "string" || typeof raw.expiry_date !== "number") {
          return null;
        }
        return {
          access_token: raw.access_token,
          ...(typeof raw.refresh_token === "string" && raw.refresh_token
            ? { refresh_token: raw.refresh_token }
            : {}),
          expiry_date: raw.expiry_date,
          ...(typeof raw.scope === "string" ? { scope: raw.scope } : {}),
          ...(typeof raw.token_type === "string" ? { token_type: raw.token_type } : {}),
        };
      } catch {
        return null;
      }
    },

    save(tokens: StoredTokens): void {
      const dir = dirname(filePath);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Ignore if parent dir is not owned by current user
      }
      const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
      writeFileSync(tmpPath, JSON.stringify(tokens, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      chmodSync(tmpPath, 0o600);
      renameSync(tmpPath, filePath);
      chmodSync(filePath, 0o600);
    },
  };
}
