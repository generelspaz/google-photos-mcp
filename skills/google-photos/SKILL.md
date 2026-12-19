---
name: google-photos
description: Use the Google Photos MCP connector (official Library API + Picker API) to authorize, pick/download photos from the user's library, upload photos/videos, and manage app-created albums.
---

# Google Photos MCP Workflow

## Capabilities & Boundaries
- **Picker API (read/download from full library):** Requires the user to manually pick photos/videos in Google Photos for each session. Base URLs expire after **60 minutes**.
- **Library API (upload & app-created albums):** Can upload photos/videos (up to 50 files per call, <= 200 MB each) and list/search/edit only albums and media items created by this app. Shared albums are not supported by Google's API.
- **Never** log, echo, or paste OAuth client secrets, access tokens, or refresh tokens in chat.
- Confirm with the user before uploading files, creating/modifying albums, or removing items from albums.

## 1. Check / Complete Auth
1. Call `photos_auth_status`.
2. If `ready` is `false`:
   - If `hasClientCredentials` is `false`, ask the user to supply their Google Cloud Desktop OAuth Client ID and Client Secret via Vault / environment secrets (or `GOOGLE_PHOTOS_CLIENT_SECRET_JSON_FILE`).
   - Otherwise call `photos_auth_start`, send the `authUrl` to the user, and if they authorize from another device, ask them to paste the final `http://127.0.0.1:8765/oauth2callback?...` URL and pass it to `photos_auth_complete`.
   - If refresh fails with `invalid_grant`, note that Google Cloud OAuth apps in **Testing** mode expire refresh tokens after 7 days; re-run `photos_auth_start`.

## 2. Pick & Download Existing Photos (Picker API)
1. Call `photos_picker_create_session` (optional `maxItemCount`).
2. Share `pickerUri` (or `pickerUriAutoclose`) with the user so they can select photos/videos in Google Photos.
3. Poll `photos_picker_get_session` (respecting `pollingConfig.pollInterval`) until `mediaItemsSet` is `true`.
4. Call `photos_picker_list_items` with `sessionId`.
5. Call `photos_picker_download_item` for each desired item's `mediaFile.baseUrl` within 60 minutes (`mode: "original_image"`, `"original_video"`, or `"resized"`).
6. Clean up by calling `photos_picker_delete_session`.

## 3. Upload & Organize App-Created Albums (Library API)
- Create an album with `photos_create_album`, then upload with `photos_upload_media` (passing `albumId` to place directly into that album).
- Manage app-created albums with `photos_list_albums`, `photos_get_album`, `photos_update_album`, `photos_album_add_items`, `photos_album_remove_items`.
- Browse app-created items with `photos_list_media_items`, `photos_search_media_items` (note: do not pass both `albumId` and `filters`), `photos_get_media_item`, and `photos_update_media_description`.
