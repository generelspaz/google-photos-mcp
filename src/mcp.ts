import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { loadConfig, type PluginConfig } from "./config.ts";
import { createLibraryClient, type LibraryClient } from "./library-api.ts";
import { createOAuthManager, type OAuthManager } from "./oauth.ts";
import { createPickerClient, type PickerClient } from "./picker-api.ts";
import { scrubSecretEnv } from "./process-env.ts";

function toolText(payload: unknown): { content: { type: "text"; text: string }[] } {
  return {
    content: [
      {
        type: "text",
        text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function toolError(error: unknown): {
  content: { type: "text"; text: string }[];
  isError: true;
} {
  const message = error instanceof Error ? error.message : "Unknown Google Photos MCP error";
  process.stderr.write(`google-photos-mcp error: ${message}\n`);
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

const dateSchema = z.object({
  year: z.number().int().min(1900).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  day: z.number().int().min(1).max(31).optional(),
});

const searchFiltersSchema = z
  .object({
    dateFilter: z
      .object({
        dates: z.array(dateSchema).optional(),
        ranges: z
          .array(
            z.object({
              startDate: dateSchema,
              endDate: dateSchema,
            }),
          )
          .optional(),
      })
      .optional(),
    contentFilter: z
      .object({
        includedContentCategories: z.array(z.string()).optional(),
        excludedContentCategories: z.array(z.string()).optional(),
      })
      .optional(),
    mediaTypeFilter: z
      .object({
        mediaTypes: z.array(z.enum(["ALL_MEDIA", "PHOTO", "VIDEO"])).optional(),
      })
      .optional(),
    featureFilter: z
      .object({
        includedFeatures: z.array(z.enum(["NONE", "FAVORITES"])).optional(),
      })
      .optional(),
    includeArchivedMedia: z.boolean().optional(),
    excludeNonAppCreatedData: z.boolean().optional(),
  })
  .optional();

export function createGooglePhotosMcpServer(
  config: PluginConfig,
  deps: {
    oauth?: OAuthManager;
    picker?: PickerClient;
    library?: LibraryClient;
  } = {},
): McpServer {
  const oauth = deps.oauth ?? createOAuthManager(config);
  const picker = deps.picker ?? createPickerClient(oauth, config.downloadDir);
  const library = deps.library ?? createLibraryClient(oauth);

  const server = new McpServer({
    name: "google-photos",
    version: "1.0.0",
  });

  // --- Auth Tools (3) ---

  server.registerTool(
    "photos_auth_status",
    {
      title: "Google Photos Auth Status",
      description:
        "Check whether Google Photos OAuth client credentials and tokens are configured, token expiry, granted scopes, and readiness. Never returns secrets or tokens.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return toolText(oauth.getStatus());
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_auth_start",
    {
      title: "Start Google Photos OAuth",
      description:
        "Generate a Google OAuth 2.0 PKCE (S256) authorization URL for Google Photos Picker & Library APIs and optionally start a short-lived loopback callback server on 127.0.0.1. If authorizing from another machine, paste the final redirect URL or code into photos_auth_complete.",
      inputSchema: {
        port: z
          .number()
          .int()
          .min(1024)
          .max(65535)
          .optional()
          .describe("Loopback redirect port (default 8765 or GOOGLE_PHOTOS_OAUTH_PORT)."),
        startCallbackServer: z
          .boolean()
          .optional()
          .describe("Whether to listen on 127.0.0.1:<port>/oauth2callback automatically (default true)."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ port, startCallbackServer }) => {
      try {
        return toolText(await oauth.startAuth({ port, startCallbackServer }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_auth_complete",
    {
      title: "Complete Google Photos OAuth",
      description:
        "Finish the Google Photos OAuth PKCE flow by exchanging an authorization code or pasted full redirect URL for tokens and saving them to the mode-600 token file. Requires the OAuth state from the pending photos_auth_start session (inside redirectUrl or as state); a missing, empty, or mismatched state is rejected.",
      inputSchema: {
        code: z.string().min(1).optional().describe("Authorization code from Google OAuth redirect."),
        redirectUrl: z
          .string()
          .min(1)
          .optional()
          .describe("Full pasted redirect URL (http://127.0.0.1:<port>/oauth2callback?state=...&code=...)."),
        state: z.string().min(1).optional().describe("State parameter to validate against the pending session. Required unless redirectUrl already includes a non-empty state."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ code, redirectUrl, state }) => {
      try {
        return toolText(await oauth.completeAuth({ code, redirectUrl, state }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // --- Picker API Tools (5) ---

  server.registerTool(
    "photos_picker_create_session",
    {
      title: "Create Google Photos Picker Session",
      description:
        "Create a Google Photos Picker API session. Returns pickerUri and pickerUriAutoclose for the user to open in Google Photos and select photos/videos from their full library.",
      inputSchema: {
        maxItemCount: z
          .number()
          .int()
          .min(1)
          .max(2000)
          .optional()
          .describe("Optional maximum number of items the user may select in this session."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ maxItemCount }) => {
      try {
        return toolText(await picker.createSession(maxItemCount));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_picker_get_session",
    {
      title: "Get Google Photos Picker Session",
      description:
        "Poll a Google Photos Picker session by sessionId to check mediaItemsSet, pollingConfig, expireTime, and pickerUri.",
      inputSchema: {
        sessionId: z.string().min(1).describe("Picker session ID returned by photos_picker_create_session."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sessionId }) => {
      try {
        return toolText(await picker.getSession(sessionId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_picker_list_items",
    {
      title: "List Picked Google Photos Items",
      description:
        "List media items selected by the user in a completed Picker session (once mediaItemsSet is true).",
      inputSchema: {
        sessionId: z.string().min(1).describe("Completed Picker session ID."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Items per page (1-100)."),
        pageToken: z.string().min(1).optional().describe("Pagination token from a previous response."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ sessionId, pageSize, pageToken }) => {
      try {
        return toolText(await picker.listItems(sessionId, { pageSize, pageToken }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_picker_download_item",
    {
      title: "Download Picked Google Photos Item",
      description:
        "Download a picked photo or video using its Picker mediaFile.baseUrl (valid for 60 minutes) with OAuth Bearer auth. Validates that baseUrl is HTTPS on a Google Photos media host and saves to outputDir.",
      inputSchema: {
        baseUrl: z.string().url().describe("mediaFile.baseUrl returned by photos_picker_list_items."),
        filename: z
          .string()
          .min(1)
          .optional()
          .describe("Plain filename (no slashes or '..'). Defaults to generated name from Content-Type."),
        outputDir: z
          .string()
          .min(1)
          .optional()
          .describe("Destination directory (defaults to ~/.local/share/google-photos-mcp/downloads)."),
        mode: z
          .enum(["original_image", "original_video", "resized"])
          .optional()
          .describe("Download mode: original_image (=d), original_video (=dv), or resized (=w{w}-h{h}[-c]). Default: original_image."),
        width: z.number().int().min(1).max(16383).optional().describe("Max width in pixels (required when mode='resized')."),
        height: z.number().int().min(1).max(16383).optional().describe("Max height in pixels (required when mode='resized')."),
        crop: z.boolean().optional().describe("Crop to exact width x height when mode='resized'."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await picker.downloadItem(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_picker_delete_session",
    {
      title: "Delete Google Photos Picker Session",
      description:
        "Delete and clean up a Picker session after retrieving the selected media items.",
      inputSchema: {
        sessionId: z.string().min(1).describe("Picker session ID to delete."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ sessionId }) => {
      try {
        return toolText(await picker.deleteSession(sessionId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  // --- Library API Tools (11) ---

  server.registerTool(
    "photos_list_albums",
    {
      title: "List App-Created Google Photos Albums",
      description:
        "List Google Photos albums created by this app (Library API is restricted to app-created albums since March 31, 2025).",
      inputSchema: {
        pageSize: z.number().int().min(1).max(50).optional().describe("Albums per page (1-50)."),
        pageToken: z.string().min(1).optional().describe("Pagination token."),
        excludeNonAppCreatedData: z
          .boolean()
          .optional()
          .describe("Exclude albums not created by this app (default true)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await library.listAlbums(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_get_album",
    {
      title: "Get App-Created Google Photos Album",
      description: "Get metadata for a single app-created Google Photos album by albumId.",
      inputSchema: {
        albumId: z.string().min(1).describe("App-created album ID."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ albumId }) => {
      try {
        return toolText(await library.getAlbum(albumId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_create_album",
    {
      title: "Create Google Photos Album",
      description: "Create a new album in the user's Google Photos library.",
      inputSchema: {
        title: z.string().min(1).max(500).describe("Title of the new album."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ title }) => {
      try {
        return toolText(await library.createAlbum(title));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_update_album",
    {
      title: "Update App-Created Google Photos Album",
      description: "Update the title and/or cover photo of an app-created Google Photos album.",
      inputSchema: {
        albumId: z.string().min(1).describe("App-created album ID."),
        title: z.string().min(1).max(500).optional().describe("New album title."),
        coverPhotoMediaItemId: z
          .string()
          .min(1)
          .optional()
          .describe("Media item ID to set as the album cover photo."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ albumId, title, coverPhotoMediaItemId }) => {
      try {
        return toolText(await library.updateAlbum(albumId, { title, coverPhotoMediaItemId }));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_list_media_items",
    {
      title: "List App-Created Media Items",
      description:
        "List media items uploaded/created by this app via the Google Photos Library API.",
      inputSchema: {
        pageSize: z.number().int().min(1).max(100).optional().describe("Items per page (1-100)."),
        pageToken: z.string().min(1).optional().describe("Pagination token."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await library.listMediaItems(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_search_media_items",
    {
      title: "Search App-Created Media Items",
      description:
        "Search app-created media items by albumId OR filters (dates, mediaType, contentCategories). Note: albumId and filters cannot be combined.",
      inputSchema: {
        albumId: z.string().min(1).optional().describe("App-created album ID to list items from (cannot be combined with filters)."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Items per page (1-100)."),
        pageToken: z.string().min(1).optional().describe("Pagination token."),
        filters: searchFiltersSchema.describe("Optional search filters (dates, contentFilter, mediaTypeFilter, featureFilter)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      try {
        return toolText(await library.searchMediaItems(args));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_get_media_item",
    {
      title: "Get App-Created Media Item",
      description: "Get metadata for a single app-created media item by mediaItemId.",
      inputSchema: {
        mediaItemId: z.string().min(1).describe("App-created media item ID."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ mediaItemId }) => {
      try {
        return toolText(await library.getMediaItem(mediaItemId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_upload_media",
    {
      title: "Upload Media to Google Photos",
      description:
        "Upload up to 50 local photo/video files (each <= 200 MB) to Google Photos and optionally add them to an app-created album. Uses raw upload followed by serialized mediaItems:batchCreate.",
      inputSchema: {
        files: z
          .array(
            z.object({
              filePath: z.string().min(1).describe("Absolute path to local photo or video file (<= 200 MB)."),
              fileName: z.string().min(1).optional().describe("Optional display filename in Google Photos."),
              description: z.string().max(1000).optional().describe("Optional caption/description."),
            }),
          )
          .min(1)
          .max(50)
          .describe("1 to 50 files to upload."),
        albumId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional app-created album ID to place the uploaded items into."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ files, albumId }) => {
      try {
        return toolText(await library.uploadMedia(files, albumId));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_album_add_items",
    {
      title: "Add Items to App-Created Album",
      description: "Add up to 50 app-created media items to an app-created Google Photos album.",
      inputSchema: {
        albumId: z.string().min(1).describe("App-created album ID."),
        mediaItemIds: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .describe("1 to 50 app-created media item IDs."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ albumId, mediaItemIds }) => {
      try {
        return toolText(await library.albumAddItems(albumId, mediaItemIds));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_album_remove_items",
    {
      title: "Remove Items from App-Created Album",
      description:
        "Remove up to 50 app-created media items from an app-created Google Photos album (does not delete items from the user's library).",
      inputSchema: {
        albumId: z.string().min(1).describe("App-created album ID."),
        mediaItemIds: z
          .array(z.string().min(1))
          .min(1)
          .max(50)
          .describe("1 to 50 app-created media item IDs to remove from the album."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async ({ albumId, mediaItemIds }) => {
      try {
        return toolText(await library.albumRemoveItems(albumId, mediaItemIds));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  server.registerTool(
    "photos_update_media_description",
    {
      title: "Update App-Created Media Description",
      description: "Update the description/caption of an app-created Google Photos media item.",
      inputSchema: {
        mediaItemId: z.string().min(1).describe("App-created media item ID."),
        description: z.string().max(1000).describe("New description text."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ mediaItemId, description }) => {
      try {
        return toolText(await library.updateMediaDescription(mediaItemId, description));
      } catch (error) {
        return toolError(error);
      }
    },
  );

  return server;
}

export async function startMcpServer(): Promise<void> {
  const config = loadConfig();
  scrubSecretEnv();
  const server = createGooglePhotosMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
