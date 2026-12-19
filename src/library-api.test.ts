import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLibraryClient } from "./library-api.ts";
import type { FetchLike, OAuthManager } from "./oauth.ts";

function fakeOAuth(token = "lib-token"): OAuthManager {
  return {
    getStatus: () => {
      throw new Error("unused");
    },
    startAuth: async () => {
      throw new Error("unused");
    },
    completeAuth: async () => {
      throw new Error("unused");
    },
    getValidAccessToken: async () => token,
    closeCallbackServer: async () => {},
  };
}

test("Library API album CRUD, add/remove items, description update, and search validation", async () => {
  const requests: Array<{ url: string; method: string; body?: string }> = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({
      url,
      method,
      body: typeof init?.body === "string" ? init.body : undefined,
    });

    if (method === "POST" && url.endsWith("/albums")) {
      return new Response(JSON.stringify({ id: "alb-1", title: "Vacation" }), { status: 200 });
    }
    if (method === "GET" && url.includes("/albums?")) {
      return new Response(JSON.stringify({ albums: [{ id: "alb-1", title: "Vacation" }] }), {
        status: 200,
      });
    }
    if (method === "PATCH" && url.includes("/albums/alb-1?")) {
      return new Response(JSON.stringify({ id: "alb-1", title: "Vacation 2026" }), {
        status: 200,
      });
    }
    if (method === "POST" && url.endsWith("/albums/alb-1:batchAddMediaItems")) {
      return new Response("{}", { status: 200 });
    }
    if (method === "POST" && url.endsWith("/albums/alb-1:batchRemoveMediaItems")) {
      return new Response("{}", { status: 200 });
    }
    if (method === "PATCH" && url.includes("/mediaItems/m-1?updateMask=description")) {
      return new Response(JSON.stringify({ id: "m-1", description: "Updated caption" }), {
        status: 200,
      });
    }
    return new Response("{}", { status: 200 });
  };

  const lib = createLibraryClient(fakeOAuth(), { fetchFn: mockFetch });

  const created = await lib.createAlbum("Vacation");
  assert.equal(created.id, "alb-1");

  const listed = await lib.listAlbums({ pageSize: 10 });
  assert.equal((listed.albums as unknown[]).length, 1);
  assert.ok(requests[1].url.includes("excludeNonAppCreatedData=true"));

  const updated = await lib.updateAlbum("alb-1", { title: "Vacation 2026" });
  assert.equal(updated.title, "Vacation 2026");
  assert.ok(requests[2].url.includes("updateMask=title"));

  const added = await lib.albumAddItems("alb-1", ["m-1", "m-2"]);
  assert.deepEqual(added, { added: 2, albumId: "alb-1" });

  const removed = await lib.albumRemoveItems("alb-1", ["m-2"]);
  assert.deepEqual(removed, { removed: 1, albumId: "alb-1" });

  const patched = await lib.updateMediaDescription("m-1", "Updated caption");
  assert.equal(patched.description, "Updated caption");

  await assert.rejects(
    () =>
      lib.searchMediaItems({
        albumId: "alb-1",
        filters: { mediaTypeFilter: { mediaTypes: ["PHOTO"] } },
      }),
    /cannot|not allow/i,
  );
});

test("Library API two-step upload + serialized batchCreate mutex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-upload-"));
  const fileA = join(dir, "a.jpg");
  const fileB = join(dir, "b.png");
  writeFileSync(fileA, Buffer.from("JPEG_BYTES_A"));
  writeFileSync(fileB, Buffer.from("PNG_BYTES_B"));

  let activeBatchCreates = 0;
  let maxConcurrentBatchCreates = 0;
  const uploadHeaders: Array<{ proto: string | null; contentType: string | null }> = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith("/uploads")) {
      uploadHeaders.push({
        proto: headers.get("X-Goog-Upload-Protocol"),
        contentType: headers.get("X-Goog-Upload-Content-Type"),
      });
      return new Response(`upload-tok-${uploadHeaders.length}`, { status: 200 });
    }
    if (url.endsWith("/mediaItems:batchCreate")) {
      activeBatchCreates++;
      maxConcurrentBatchCreates = Math.max(maxConcurrentBatchCreates, activeBatchCreates);
      await new Promise((r) => setTimeout(r, 25));
      const body = JSON.parse(String(init?.body)) as {
        newMediaItems: Array<{ simpleMediaItem: { uploadToken: string; fileName: string } }>;
      };
      activeBatchCreates--;
      return new Response(
        JSON.stringify({
          newMediaItemResults: body.newMediaItems.map((n, i) => ({
            uploadToken: n.simpleMediaItem.uploadToken,
            status: { message: "Success" },
            mediaItem: { id: `created-${i}`, filename: n.simpleMediaItem.fileName },
          })),
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const lib = createLibraryClient(fakeOAuth(), { fetchFn: mockFetch });
    const [r1, r2] = await Promise.all([
      lib.uploadMedia([{ filePath: fileA, description: "first" }], "alb-1"),
      lib.uploadMedia([{ filePath: fileB, description: "second" }]),
    ]);

    assert.equal(r1.uploadedCount, 1);
    assert.equal(r2.uploadedCount, 1);
    assert.equal(maxConcurrentBatchCreates, 1, "batchCreate calls must be serialized by mutex");
    assert.equal(uploadHeaders.length, 2);
    assert.equal(uploadHeaders[0].proto, "raw");
    assert.ok(uploadHeaders.some((h) => h.contentType === "image/jpeg"));
    assert.ok(uploadHeaders.some((h) => h.contentType === "image/png"));
    // Ensure raw upload tokens are omitted from returned payload
    assert.ok(!JSON.stringify(r1).includes("upload-tok-"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
