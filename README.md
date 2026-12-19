# google-photos-mcp

A stdio [Model Context Protocol](https://modelcontextprotocol.io) server for Google Photos. It exposes 19 tools over the official Google Photos Picker API and Photos Library API, and handles OAuth 2.0 with PKCE, token storage, and token refresh itself.

It is packaged as a plugin for Grok Bot and other MCP hosts, and works with any MCP client that can launch a stdio server.

## Safety architecture

The server is built so an agent gets only the access a task needs, and so credentials stay on the machine that runs it.

- **Least-privilege media access through the Picker API.** Reading from the user's existing library goes through a Picker session. The user opens `pickerUri` in Google Photos and selects items by hand, and the server can list and download only what was selected in that session. `photos_picker_delete_session` removes the session afterwards. The server never browses the full library.
- **App-scoped Library API boundaries.** The Library API scopes requested are `photoslibrary.appendonly`, `photoslibrary.readonly.appcreateddata`, and `photoslibrary.edit.appcreateddata`. Library API calls can read and change only albums and media items created by this app. `photos_album_remove_items` takes items out of an album and does not delete them from the library. The bundled skill in [`skills/google-photos/SKILL.md`](skills/google-photos/SKILL.md) also tells the agent to confirm with the user before uploading files or changing albums.
- **Local secret and token isolation.** Authorization uses OAuth 2.0 with PKCE (S256), so an intercepted authorization code cannot be exchanged without the code verifier held in the server process. The callback server listens only on `127.0.0.1` and shuts down after 5 minutes. Tokens are written atomically to a mode `600` file, by default `~/.config/google-photos-mcp/tokens.json`, outside the repository, and `.gitignore` excludes `.env`, `secrets/`, and `tokens.json`. Concurrent refreshes are serialized through a mutex so one refresh runs at a time. After startup the server deletes the client credential variables from its own environment. `photos_auth_status` reports configuration state without returning secrets or tokens, and credentials are not stored in code.
- **Automated verification.** `npm run typecheck`, `npm run build`, and `npm test` run without credentials or network calls to Google. The tests cover config loading, token file permissions, the PKCE flow, the loopback callback, token refresh, Picker download host checks, and serialized uploads. A live stdio smoke test starts the server through `bin/launch-mcp.sh`, checks that all 19 tools are registered, and calls `photos_auth_status`.

## What it does

- **Picker API** (scope `photospicker.mediaitems.readonly`): creates a picker session, gives the user a `pickerUri` to open in Google Photos, polls until they finish selecting, lists the selected items, downloads them with OAuth authorization, and deletes the session afterwards. This is the only supported way to read items from the user's existing library.
- **Library API** (scopes `photoslibrary.appendonly`, `photoslibrary.readonly.appcreateddata`, `photoslibrary.edit.appcreateddata`): uploads photos and videos (up to 50 files per call, 200 MB each), creates, lists, and updates app-created albums, adds or removes items in those albums, lists and searches app-created media, and updates media descriptions.
- **OAuth 2.0 with PKCE (S256)**: builds the authorization URL, runs a short-lived loopback callback server on `127.0.0.1`, or accepts a pasted redirect URL when the browser is on another machine. Access tokens refresh automatically, and concurrent refreshes are serialized so only one refresh runs at a time.
- **Token storage**: tokens are written atomically to a file with mode `600` inside a directory with mode `700`. `photos_auth_status` reports configuration state without returning secrets or tokens.

Since March 31, 2025, the Library API can only see albums and media items created by the same OAuth app. Browsing or downloading anything else in the library goes through the Picker API, where the user selects items by hand.

## Architecture

```mermaid
flowchart LR
    Client["MCP client<br/>(Grok Bot, Claude Desktop, Cursor, ...)"]
    subgraph Server["google-photos-mcp (stdio)"]
        Tools["MCP tool handlers<br/>src/mcp.ts"]
        OAuth["OAuth manager<br/>PKCE S256, loopback callback,<br/>serialized token refresh"]
        Store["Token store<br/>mode 600 file"]
        Picker["Picker API client"]
        Library["Library API client<br/>serialized batchCreate"]
    end
    Google["Google OAuth 2.0<br/>accounts.google.com"]
    PickerAPI["Google Photos Picker API<br/>photospicker.googleapis.com"]
    LibraryAPI["Google Photos Library API<br/>photoslibrary.googleapis.com"]

    Client -- "JSON-RPC over stdin/stdout" --> Tools
    Tools --> OAuth
    Tools --> Picker
    Tools --> Library
    OAuth -- "read / write tokens" --> Store
    OAuth -- "code exchange, refresh" --> Google
    Picker -- "Bearer token" --> OAuth
    Library -- "Bearer token" --> OAuth
    Picker -- "sessions, media items, downloads" --> PickerAPI
    Library -- "uploads, albums, media items" --> LibraryAPI
```

A request comes in over stdio, the tool handler asks the OAuth manager for a valid access token (refreshing it first if it expires within 60 seconds), and the Picker or Library client calls the matching Google API.

## Tools

All 19 tools are registered in [`src/mcp.ts`](src/mcp.ts).

### Auth (3)

| Tool | Description |
| --- | --- |
| `photos_auth_status` | Reports whether client credentials and tokens are configured, token expiry, granted scopes, and readiness. Never returns secrets or tokens. |
| `photos_auth_start` | Builds a PKCE (S256) authorization URL and, by default, starts a loopback callback server on `127.0.0.1`. Optional `port` and `startCallbackServer`. |
| `photos_auth_complete` | Exchanges an authorization `code` or a pasted `redirectUrl` for tokens and saves them to the token file. |

### Picker API (5)

| Tool | Description |
| --- | --- |
| `photos_picker_create_session` | Creates a picker session and returns `pickerUri` and `pickerUriAutoclose` for the user to open in Google Photos. Optional `maxItemCount`. |
| `photos_picker_get_session` | Polls a session by `sessionId` for `mediaItemsSet`, `pollingConfig`, `expireTime`, and `pickerUri`. |
| `photos_picker_list_items` | Lists the media items the user selected in a completed session. |
| `photos_picker_download_item` | Downloads a picked photo or video from its `mediaFile.baseUrl` (valid for 60 minutes). Checks that the URL is HTTPS on a Google Photos media host (`*.googleusercontent.com` or `*.ggpht.com`). Modes: `original_image`, `original_video`, `resized` (with `width`, `height`, `crop`). |
| `photos_picker_delete_session` | Deletes a picker session after the selected items have been retrieved. |

### Library API (11)

| Tool | Description |
| --- | --- |
| `photos_list_albums` | Lists albums created by this app. |
| `photos_get_album` | Gets metadata for one app-created album by `albumId`. |
| `photos_create_album` | Creates a new album. |
| `photos_update_album` | Updates the title and/or cover photo of an app-created album. |
| `photos_list_media_items` | Lists media items created by this app. |
| `photos_search_media_items` | Searches app-created media by `albumId` or by filters (dates, media type, content categories). The two cannot be combined. |
| `photos_get_media_item` | Gets metadata for one app-created media item by `mediaItemId`. |
| `photos_upload_media` | Uploads 1 to 50 local files (200 MB max each), optionally into an app-created album. Each file is uploaded as raw bytes, then `mediaItems:batchCreate` calls run one at a time. |
| `photos_album_add_items` | Adds up to 50 app-created media items to an app-created album. |
| `photos_album_remove_items` | Removes up to 50 app-created media items from an app-created album. The items stay in the library. |
| `photos_update_media_description` | Updates the description of an app-created media item. |

## Requirements

- Node.js 20.19 or newer
- A Google Cloud project with the Google Photos Picker API and the Photos Library API enabled
- An OAuth 2.0 client of type Desktop app

## Setup

### 1. Google Cloud

1. In [Google Cloud Console](https://console.cloud.google.com/), create or select a project (for example `your-gcp-project-id`).
2. Enable the **Google Photos Picker API** (not the Google Drive Picker API) and the **Photos Library API**.
3. Configure the OAuth consent screen with these scopes:
   - `https://www.googleapis.com/auth/photospicker.mediaitems.readonly`
   - `https://www.googleapis.com/auth/photoslibrary.appendonly`
   - `https://www.googleapis.com/auth/photoslibrary.readonly.appcreateddata`
   - `https://www.googleapis.com/auth/photoslibrary.edit.appcreateddata`
4. If the consent screen stays in Testing mode, add your Google account as a test user. Google expires refresh tokens for apps in Testing mode after 7 days, so you will need to run `photos_auth_start` again when that happens.
5. Create an **OAuth client ID** of type **Desktop app**. You will get a client ID like `YOUR_CLIENT_ID.apps.googleusercontent.com` and a client secret.

### 2. Install and build

```bash
git clone https://github.com/<owner>/google-photos-mcp.git
cd google-photos-mcp
npm ci
npm run build
```

`npm ci` also runs the build through the `prepare` script.

### 3. Provide credentials

Set credentials as environment variables, or point to files that hold them. Any of these work:

- `GOOGLE_PHOTOS_CLIENT_ID` and `GOOGLE_PHOTOS_CLIENT_SECRET`
- `GOOGLE_PHOTOS_CLIENT_ID_FILE` and `GOOGLE_PHOTOS_CLIENT_SECRET_FILE`, each naming a file that contains the value
- `GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE`, naming the `client_secret_*.json` file downloaded from Google Cloud Console

[`.env.example`](.env.example) lists every variable. `bin/launch-mcp.sh` loads a `.env` file from the repo root if one exists, and `.env` is gitignored. Keep credential and token files readable only by your user (`chmod 600`).

After startup the server removes the client credential variables from its own environment.

### 4. Connect an MCP client

Example client configuration:

```json
{
  "mcpServers": {
    "google-photos": {
      "command": "bash",
      "args": ["/path/to/google-photos-mcp/bin/launch-mcp.sh"]
    }
  }
}
```

If the client passes environment variables itself, add an `env` block with `GOOGLE_PHOTOS_CLIENT_ID` and `GOOGLE_PHOTOS_CLIENT_SECRET`. [`mcp.json`](mcp.json) shows the plugin manifest form, which forwards the `GOOGLE_PHOTOS_*` variables from the host.

### 5. Authorize

1. Call `photos_auth_status` to confirm credentials are loaded.
2. Call `photos_auth_start` and open the returned `authUrl` in a browser. Approve access.
3. If the browser runs on the same machine as the server, the loopback callback on `http://127.0.0.1:8765/oauth2callback` finishes the flow automatically.
4. If the browser runs elsewhere, it lands on a callback URL that does not load. Copy the full `http://127.0.0.1:8765/oauth2callback?state=...&code=...` URL from the address bar and pass it to `photos_auth_complete` as `redirectUrl`.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `GOOGLE_PHOTOS_CLIENT_ID` | OAuth desktop client ID | none |
| `GOOGLE_PHOTOS_CLIENT_SECRET` | OAuth desktop client secret | none |
| `GOOGLE_PHOTOS_CLIENT_ID_FILE` | File containing the client ID | none |
| `GOOGLE_PHOTOS_CLIENT_SECRET_FILE` | File containing the client secret | none |
| `GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE` | Downloaded Desktop OAuth client JSON | none |
| `GOOGLE_PHOTOS_TOKEN_FILE` | Token file path | `~/.config/google-photos-mcp/tokens.json` |
| `GOOGLE_PHOTOS_DOWNLOAD_DIR` | Default directory for Picker downloads | `~/.local/share/google-photos-mcp/downloads` |
| `GOOGLE_PHOTOS_OAUTH_PORT` | Loopback callback port (1024 to 65535) | `8765` |

Paths must be absolute. A leading `~` is not expanded.

MCP hosts sometimes pass unexpanded placeholders such as `${GOOGLE_PHOTOS_TOKEN_FILE}` when a variable is not set. The launcher script and the config loader both treat those values as unset.

## Development

```bash
npm run typecheck   # tsc --noEmit
npm run build       # compile src/ to dist/
npm test            # node:test suites via tsx, including a live stdio smoke test
npm run mcp         # run the server from source with tsx
```

The tests mock Google's HTTP endpoints, so they need no credentials and make no network calls. The smoke test starts the server through `bin/launch-mcp.sh`, checks that all 19 tools are registered, and calls `photos_auth_status`.

## Layout

```
bin/            launcher scripts (env loading, build check)
src/            server, OAuth, Picker and Library clients, token store
src/*.test.ts   unit tests and stdio smoke test
skills/         agent skill describing the tool workflows
mcp.json        plugin MCP server manifest
plugin.json     plugin manifest
```

## License

[MIT](LICENSE)
