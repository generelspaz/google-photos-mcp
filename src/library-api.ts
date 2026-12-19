import { readFileSync, statSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { createKeyedMutex } from "./mutex.ts";
import type { FetchLike, OAuthManager } from "./oauth.ts";

export const LIBRARY_API_BASE = "https://photoslibrary.googleapis.com/v1";
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024; // 200 MB
export const MAX_BATCH_SIZE = 50;

export type UploadFileSpec = {
  filePath: string;
  fileName?: string;
  description?: string;
};

export type SearchFilters = {
  dateFilter?: {
    dates?: Array<{ year?: number; month?: number; day?: number }>;
    ranges?: Array<{
      startDate: { year?: number; month?: number; day?: number };
      endDate: { year?: number; month?: number; day?: number };
    }>;
  };
  contentFilter?: {
    includedContentCategories?: string[];
    excludedContentCategories?: string[];
  };
  mediaTypeFilter?: {
    mediaTypes?: Array<"ALL_MEDIA" | "PHOTO" | "VIDEO">;
  };
  featureFilter?: {
    includedFeatures?: Array<"NONE" | "FAVORITES">;
  };
  includeArchivedMedia?: boolean;
  excludeNonAppCreatedData?: boolean;
};

export type LibraryClient = {
  listAlbums: (options?: {
    pageSize?: number;
    pageToken?: string;
    excludeNonAppCreatedData?: boolean;
  }) => Promise<Record<string, unknown>>;
  getAlbum: (albumId: string) => Promise<Record<string, unknown>>;
  createAlbum: (title: string) => Promise<Record<string, unknown>>;
  updateAlbum: (
    albumId: string,
    updates: { title?: string; coverPhotoMediaItemId?: string },
  ) => Promise<Record<string, unknown>>;
  listMediaItems: (options?: {
    pageSize?: number;
    pageToken?: string;
  }) => Promise<Record<string, unknown>>;
  searchMediaItems: (options: {
    albumId?: string;
    pageSize?: number;
    pageToken?: string;
    filters?: SearchFilters;
  }) => Promise<Record<string, unknown>>;
  getMediaItem: (mediaItemId: string) => Promise<Record<string, unknown>>;
  uploadMedia: (
    files: UploadFileSpec[],
    albumId?: string,
  ) => Promise<Record<string, unknown>>;
  albumAddItems: (
    albumId: string,
    mediaItemIds: string[],
  ) => Promise<{ added: number; albumId: string }>;
  albumRemoveItems: (
    albumId: string,
    mediaItemIds: string[],
  ) => Promise<{ removed: number; albumId: string }>;
  updateMediaDescription: (
    mediaItemId: string,
    description: string,
  ) => Promise<Record<string, unknown>>;
};

export function inferMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".ico": "image/x-icon",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".mkv": "video/x-matroska",
    ".webm": "video/webm",
    ".avi": "video/x-msvideo",
    ".3gp": "video/3gpp",
  };
  return map[ext] ?? "application/octet-stream";
}

function asciiHeaderFileName(name: string): string {
  return name.replace(/[^\x20-\x7E]/g, "_").replace(/[\r\n]/g, "_");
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

export function createLibraryClient(
  oauth: OAuthManager,
  deps: { fetchFn?: FetchLike; apiBase?: string } = {},
): LibraryClient {
  const fetchFn: FetchLike = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const apiBase = deps.apiBase ?? LIBRARY_API_BASE;
  const uploadMutex = createKeyedMutex();

  async function authedJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const token = await oauth.getValidAccessToken();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const resp = await fetchFn(url, { ...init, headers });
    if (!resp.ok) {
      throw new Error(`Google Photos Library API error: ${await readApiError(resp)}`);
    }
    const text = await resp.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  return {
    async listAlbums(options = {}): Promise<Record<string, unknown>> {
      const params = new URLSearchParams();
      if (typeof options.pageSize === "number") {
        params.set("pageSize", String(options.pageSize));
      }
      if (options.pageToken) {
        params.set("pageToken", options.pageToken);
      }
      const excludeNonApp = options.excludeNonAppCreatedData ?? true;
      params.set("excludeNonAppCreatedData", String(excludeNonApp));
      return authedJson<Record<string, unknown>>(`${apiBase}/albums?${params.toString()}`, {
        method: "GET",
      });
    },

    async getAlbum(albumId: string): Promise<Record<string, unknown>> {
      return authedJson<Record<string, unknown>>(
        `${apiBase}/albums/${encodeURIComponent(albumId.trim())}`,
        { method: "GET" },
      );
    },

    async createAlbum(title: string): Promise<Record<string, unknown>> {
      return authedJson<Record<string, unknown>>(`${apiBase}/albums`, {
        method: "POST",
        body: JSON.stringify({ album: { title } }),
      });
    },

    async updateAlbum(
      albumId: string,
      updates: { title?: string; coverPhotoMediaItemId?: string },
    ): Promise<Record<string, unknown>> {
      const masks: string[] = [];
      const body: Record<string, string> = {};
      if (updates.title !== undefined) {
        masks.push("title");
        body.title = updates.title;
      }
      if (updates.coverPhotoMediaItemId !== undefined) {
        masks.push("coverPhotoMediaItemId");
        body.coverPhotoMediaItemId = updates.coverPhotoMediaItemId;
      }
      if (masks.length === 0) {
        throw new Error("Provide at least one of 'title' or 'coverPhotoMediaItemId'.");
      }
      const params = new URLSearchParams({ updateMask: masks.join(",") });
      return authedJson<Record<string, unknown>>(
        `${apiBase}/albums/${encodeURIComponent(albumId.trim())}?${params.toString()}`,
        {
          method: "PATCH",
          body: JSON.stringify(body),
        },
      );
    },

    async listMediaItems(options = {}): Promise<Record<string, unknown>> {
      const params = new URLSearchParams();
      if (typeof options.pageSize === "number") {
        params.set("pageSize", String(options.pageSize));
      }
      if (options.pageToken) {
        params.set("pageToken", options.pageToken);
      }
      const qs = params.toString();
      return authedJson<Record<string, unknown>>(
        `${apiBase}/mediaItems${qs ? `?${qs}` : ""}`,
        { method: "GET" },
      );
    },

    async searchMediaItems(options): Promise<Record<string, unknown>> {
      if (options.albumId && options.filters) {
        throw new Error(
          "Google Photos Library API does not allow specifying both 'albumId' and 'filters' in mediaItems:search.",
        );
      }
      const body: Record<string, unknown> = {};
      if (options.albumId) body.albumId = options.albumId;
      if (typeof options.pageSize === "number") body.pageSize = options.pageSize;
      if (options.pageToken) body.pageToken = options.pageToken;
      if (options.filters) body.filters = options.filters;
      return authedJson<Record<string, unknown>>(`${apiBase}/mediaItems:search`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    },

    async getMediaItem(mediaItemId: string): Promise<Record<string, unknown>> {
      return authedJson<Record<string, unknown>>(
        `${apiBase}/mediaItems/${encodeURIComponent(mediaItemId.trim())}`,
        { method: "GET" },
      );
    },

    async uploadMedia(files: UploadFileSpec[], albumId?: string): Promise<Record<string, unknown>> {
      if (files.length === 0 || files.length > MAX_BATCH_SIZE) {
        throw new Error(`files must contain between 1 and ${MAX_BATCH_SIZE} items.`);
      }

      // Pre-validate all files before uploading anything
      const validated = files.map((spec) => {
        const resolvedPath = resolve(spec.filePath);
        let st;
        try {
          st = statSync(resolvedPath);
        } catch {
          throw new Error(`Upload file not found: ${resolvedPath}`);
        }
        if (!st.isFile()) {
          throw new Error(`Upload path is not a regular file: ${resolvedPath}`);
        }
        if (st.size === 0) {
          throw new Error(`Upload file is empty (0 bytes): ${resolvedPath}`);
        }
        if (st.size > MAX_UPLOAD_BYTES) {
          throw new Error(
            `Upload file exceeds 200 MB limit (${st.size} bytes): ${resolvedPath}`,
          );
        }
        const fileName = spec.fileName?.trim() || basename(resolvedPath);
        const mimeType = inferMimeType(resolvedPath);
        return {
          resolvedPath,
          fileName,
          mimeType,
          description: spec.description,
          size: st.size,
        };
      });

      // Step 1: Upload raw bytes sequentially to get upload tokens
      const newMediaItems: Array<{
        description?: string;
        simpleMediaItem: { fileName: string; uploadToken: string };
      }> = [];

      for (const item of validated) {
        const token = await oauth.getValidAccessToken();
        const bytes = readFileSync(item.resolvedPath);
        const resp = await fetchFn(`${apiBase}/uploads`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-type": "application/octet-stream",
            "X-Goog-Upload-Content-Type": item.mimeType,
            "X-Goog-Upload-Protocol": "raw",
            "X-Goog-Upload-File-Name": asciiHeaderFileName(item.fileName),
          },
          body: bytes,
        });
        if (!resp.ok) {
          throw new Error(
            `Failed to upload bytes for '${item.fileName}': ${await readApiError(resp)}`,
          );
        }
        const uploadToken = (await resp.text()).trim();
        if (!uploadToken) {
          throw new Error(`Google Photos returned an empty upload token for '${item.fileName}'.`);
        }
        newMediaItems.push({
          ...(item.description ? { description: item.description } : {}),
          simpleMediaItem: {
            fileName: item.fileName,
            uploadToken,
          },
        });
      }

      // Step 2: Serialize mediaItems:batchCreate via per-process mutex
      const batchResult = await uploadMutex.run("batchCreate", async () => {
        const body: Record<string, unknown> = { newMediaItems };
        if (albumId) body.albumId = albumId;
        return authedJson<{
          newMediaItemResults?: Array<{
            uploadToken?: string;
            status?: unknown;
            mediaItem?: unknown;
          }>;
        }>(`${apiBase}/mediaItems:batchCreate`, {
          method: "POST",
          body: JSON.stringify(body),
        });
      });

      // Omit raw uploadToken from returned results
      const results = (batchResult.newMediaItemResults ?? []).map((entry, idx) => ({
        fileName: validated[idx]?.fileName,
        status: entry.status,
        mediaItem: entry.mediaItem,
      }));

      return {
        uploadedCount: results.length,
        ...(albumId ? { albumId } : {}),
        results,
      };
    },

    async albumAddItems(
      albumId: string,
      mediaItemIds: string[],
    ): Promise<{ added: number; albumId: string }> {
      if (mediaItemIds.length === 0 || mediaItemIds.length > MAX_BATCH_SIZE) {
        throw new Error(`mediaItemIds must contain between 1 and ${MAX_BATCH_SIZE} IDs.`);
      }
      await authedJson<Record<string, unknown>>(
        `${apiBase}/albums/${encodeURIComponent(albumId.trim())}:batchAddMediaItems`,
        {
          method: "POST",
          body: JSON.stringify({ mediaItemIds }),
        },
      );
      return { added: mediaItemIds.length, albumId: albumId.trim() };
    },

    async albumRemoveItems(
      albumId: string,
      mediaItemIds: string[],
    ): Promise<{ removed: number; albumId: string }> {
      if (mediaItemIds.length === 0 || mediaItemIds.length > MAX_BATCH_SIZE) {
        throw new Error(`mediaItemIds must contain between 1 and ${MAX_BATCH_SIZE} IDs.`);
      }
      await authedJson<Record<string, unknown>>(
        `${apiBase}/albums/${encodeURIComponent(albumId.trim())}:batchRemoveMediaItems`,
        {
          method: "POST",
          body: JSON.stringify({ mediaItemIds }),
        },
      );
      return { removed: mediaItemIds.length, albumId: albumId.trim() };
    },

    async updateMediaDescription(
      mediaItemId: string,
      description: string,
    ): Promise<Record<string, unknown>> {
      const params = new URLSearchParams({ updateMask: "description" });
      return authedJson<Record<string, unknown>>(
        `${apiBase}/mediaItems/${encodeURIComponent(mediaItemId.trim())}?${params.toString()}`,
        {
          method: "PATCH",
          body: JSON.stringify({ description }),
        },
      );
    },
  };
}
