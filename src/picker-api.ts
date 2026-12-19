import { createWriteStream, mkdirSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FetchLike, OAuthManager } from "./oauth.ts";

export const PICKER_API_BASE = "https://photospicker.googleapis.com/v1";

const ALLOWED_MEDIA_HOST_RE = /^(?:[a-z0-9-]+.)?(?:googleusercontent.com|ggpht.com)$/;

export type DownloadMode = "original_image" | "original_video" | "resized";

export type DownloadItemInput = {
  baseUrl: string;
  filename?: string;
  outputDir?: string;
  mode?: DownloadMode;
  width?: number;
  height?: number;
  crop?: boolean;
};

export type DownloadItemResult = {
  savedPath: string;
  filename: string;
  bytes: number;
  contentType: string | null;
};

export type PickerSession = {
  id: string;
  pickerUri: string;
  pickerUriAutoclose?: string;
  pollingConfig?: {
    pollInterval?: string;
    timeoutIn?: string;
  };
  expireTime?: string;
  mediaItemsSet?: boolean;
  pickingConfig?: {
    maxItemCount?: string;
  };
};

export type PickerClient = {
  createSession: (maxItemCount?: number) => Promise<PickerSession>;
  getSession: (sessionId: string) => Promise<PickerSession>;
  listItems: (
    sessionId: string,
    options?: { pageSize?: number; pageToken?: string },
  ) => Promise<Record<string, unknown>>;
  downloadItem: (input: DownloadItemInput) => Promise<DownloadItemResult>;
  deleteSession: (sessionId: string) => Promise<{ deleted: true; sessionId: string }>;
};

export function validateGooglePhotosMediaUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid baseUrl: must be a valid HTTPS URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Invalid baseUrl: only HTTPS URLs are permitted.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Invalid baseUrl: embedded credentials are not permitted.");
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_MEDIA_HOST_RE.test(host)) {
    throw new Error(
      `Refusing to send OAuth Bearer token to untrusted host '${host}'. Only Google Photos media hosts (*.googleusercontent.com, *.ggpht.com) are allowed.`,
    );
  }
  return parsed;
}

export function buildDownloadUrl(
  baseUrl: string,
  mode: DownloadMode = "original_image",
  width?: number,
  height?: number,
  crop?: boolean,
): string {
  const parsed = validateGooglePhotosMediaUrl(baseUrl);
  // Preserve base URL without trailing whitespace
  const clean = parsed.toString();

  if (mode === "original_image") {
    return `${clean}=d`;
  }
  if (mode === "original_video") {
    return `${clean}=dv`;
  }
  if (mode === "resized") {
    if (
      typeof width !== "number" ||
      typeof height !== "number" ||
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 1 ||
      width > 16383 ||
      height < 1 ||
      height > 16383
    ) {
      throw new Error(
        "mode='resized' requires integer width and height between 1 and 16383.",
      );
    }
    return `${clean}=w${width}-h${height}${crop ? "-c" : ""}`;
  }
  throw new Error(`Unsupported download mode: ${String(mode)}`);
}

function extFromContentType(contentType: string | null): string {
  const mime = (contentType || "").split(";")[0].trim().toLowerCase();
  const map: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/avif": ".avif",
    "image/tiff": ".tiff",
    "image/bmp": ".bmp",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "video/x-matroska": ".mkv",
  };
  return map[mime] ?? ".bin";
}

export function sanitizeFilename(rawName: string | undefined, contentType: string | null): string {
  if (rawName) {
    // Reject path traversal or directory components explicitly before sanitizing
    if (rawName.includes("..") || rawName.includes("/") || rawName.includes("\\")) {
      throw new Error(
        "Invalid filename: must be a plain file name without directory separators or '..'.",
      );
    }
    const base = basename(rawName)
      .replace(/[\x00-\x1f\x7f]/g, "")
      .trim();
    if (!base || base === "." || base === "..") {
      throw new Error("Invalid filename: must not be empty or '.' / '..'.");
    }
    return base;
  }
  const ext = extFromContentType(contentType);
  return `google-photo-${Date.now()}${ext}`;
}

async function readApiError(resp: Response): Promise<string> {
  try {
    const data = (await resp.json()) as { error?: { message?: string; status?: string } };
    if (data.error?.message) {
      return `${data.error.status ? `${data.error.status}: ` : ""}${data.error.message}`;
    }
  } catch {
    // fall through
  }
  return `HTTP ${resp.status} ${resp.statusText}`.trim();
}

export function createPickerClient(
  oauth: OAuthManager,
  defaultDownloadDir: string,
  deps: { fetchFn?: FetchLike; apiBase?: string } = {},
): PickerClient {
  const fetchFn: FetchLike = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const apiBase = deps.apiBase ?? PICKER_API_BASE;

  async function authedJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const token = await oauth.getValidAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const resp = await fetchFn(url, { ...init, headers });
    if (!resp.ok) {
      throw new Error(`Google Photos Picker API error: ${await readApiError(resp)}`);
    }
    const text = await resp.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  return {
    async createSession(maxItemCount?: number): Promise<PickerSession> {
      const body =
        typeof maxItemCount === "number"
          ? { pickingConfig: { maxItemCount: String(maxItemCount) } }
          : {};
      const session = await authedJson<PickerSession>(`${apiBase}/sessions`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return {
        ...session,
        ...(session.pickerUri
          ? { pickerUriAutoclose: `${session.pickerUri}/autoclose` }
          : {}),
      };
    },

    async getSession(sessionId: string): Promise<PickerSession> {
      const id = encodeURIComponent(sessionId.trim());
      return authedJson<PickerSession>(`${apiBase}/sessions/${id}`, {
        method: "GET",
      });
    },

    async listItems(
      sessionId: string,
      options: { pageSize?: number; pageToken?: string } = {},
    ): Promise<Record<string, unknown>> {
      const params = new URLSearchParams({ sessionId: sessionId.trim() });
      if (typeof options.pageSize === "number") {
        params.set("pageSize", String(options.pageSize));
      }
      if (options.pageToken) {
        params.set("pageToken", options.pageToken);
      }
      return authedJson<Record<string, unknown>>(`${apiBase}/mediaItems?${params.toString()}`, {
        method: "GET",
      });
    },

    async downloadItem(input: DownloadItemInput): Promise<DownloadItemResult> {
      const downloadUrl = buildDownloadUrl(
        input.baseUrl,
        input.mode ?? "original_image",
        input.width,
        input.height,
        input.crop,
      );

      // Validate filename early if supplied
      if (input.filename !== undefined) {
        sanitizeFilename(input.filename, null);
      }

      const token = await oauth.getValidAccessToken();
      const resp = await fetchFn(downloadUrl, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      });

      if (!resp.ok) {
        throw new Error(
          `Failed to download picked media item: ${await readApiError(resp)} (note: Picker baseUrls expire after 60 minutes)`,
        );
      }

      const contentType = resp.headers.get("content-type");
      const filename = sanitizeFilename(input.filename, contentType);
      const outDir = resolve(input.outputDir?.trim() || defaultDownloadDir);
      mkdirSync(outDir, { recursive: true });

      const destPath = resolve(outDir, filename);
      if (destPath !== outDir && !destPath.startsWith(`${outDir}${sep}`)) {
        throw new Error("Resolved destination path escapes outputDir.");
      }

      let bytes = 0;
      if (resp.body) {
        const ws = createWriteStream(destPath);
        const nodeStream = Readable.fromWeb(resp.body as unknown as import("node:stream/web").ReadableStream);
        nodeStream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
        });
        await pipeline(nodeStream, ws);
      } else {
        const buf = Buffer.from(await resp.arrayBuffer());
        bytes = buf.length;
        const ws = createWriteStream(destPath);
        await pipeline(Readable.from([buf]), ws);
      }

      return {
        savedPath: destPath,
        filename,
        bytes,
        contentType,
      };
    },

    async deleteSession(sessionId: string): Promise<{ deleted: true; sessionId: string }> {
      const id = encodeURIComponent(sessionId.trim());
      await authedJson<Record<string, unknown>>(`${apiBase}/sessions/${id}`, {
        method: "DELETE",
      });
      return { deleted: true, sessionId: sessionId.trim() };
    },
  };
}
