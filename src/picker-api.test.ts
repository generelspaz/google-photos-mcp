import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { FetchLike, OAuthManager } from "./oauth.ts";
import { buildDownloadUrl, createPickerClient, sanitizeFilename } from "./picker-api.ts";

function fakeOAuth(token = "bearer-tok-123"): OAuthManager {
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

test("Picker API session create/get/list/download/delete with Bearer auth and host validation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gp-picker-"));
  const calls: Array<{ url: string; method: string; auth: string | null; body?: string }> = [];

  const mockFetch: FetchLike = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method,
      auth: headers.get("Authorization"),
      body: typeof init?.body === "string" ? init.body : undefined,
    });

    if (method === "POST" && url.endsWith("/sessions")) {
      return new Response(
        JSON.stringify({
          id: "sess-1",
          pickerUri: "https://photospicker.google.com/session/sess-1",
          pollingConfig: { pollInterval: "5s", timeoutIn: "1800s" },
          expireTime: "2026-12-19T02:00:00Z",
          mediaItemsSet: false,
        }),
        { status: 200 },
      );
    }
    if (method === "GET" && url.endsWith("/sessions/sess-1")) {
      return new Response(
        JSON.stringify({
          id: "sess-1",
          pickerUri: "https://photospicker.google.com/session/sess-1",
          mediaItemsSet: true,
        }),
        { status: 200 },
      );
    }
    if (method === "GET" && url.includes("/mediaItems?sessionId=sess-1")) {
      return new Response(
        JSON.stringify({
          mediaItems: [
            {
              id: "item-1",
              type: "PHOTO",
              mediaFile: {
                baseUrl: "https://lh3.googleusercontent.com/p/AF12345",
                mimeType: "image/jpeg",
                filename: "sample-photo.jpg",
              },
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (method === "GET" && url === "https://lh3.googleusercontent.com/p/AF12345=d") {
      return new Response(Buffer.from("FAKEJPEGDATA"), {
        status: 200,
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (method === "DELETE" && url.endsWith("/sessions/sess-1")) {
      return new Response("", { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const picker = createPickerClient(fakeOAuth(), dir, { fetchFn: mockFetch });

    const created = await picker.createSession(10);
    assert.equal(created.id, "sess-1");
    assert.equal(created.pickerUriAutoclose, "https://photospicker.google.com/session/sess-1/autoclose");
    assert.equal(calls[0].body, JSON.stringify({ pickingConfig: { maxItemCount: "10" } }));

    const polled = await picker.getSession("sess-1");
    assert.equal(polled.mediaItemsSet, true);

    const listed = await picker.listItems("sess-1", { pageSize: 25 });
    assert.equal((listed.mediaItems as unknown[]).length, 1);

    // Download sends Bearer token to validated googleusercontent.com host
    const dl = await picker.downloadItem({
      baseUrl: "https://lh3.googleusercontent.com/p/AF12345",
      filename: "sample-photo.jpg",
      mode: "original_image",
    });
    assert.equal(dl.bytes, 12);
    assert.equal(dl.contentType, "image/jpeg");
    assert.equal(readFileSync(dl.savedPath, "utf8"), "FAKEJPEGDATA");
    const dlCall = calls.find((c) => c.url.includes("googleusercontent.com"));
    assert.equal(dlCall?.auth, "Bearer bearer-tok-123");

    // Reject untrusted host BEFORE calling fetch
    const callsBeforeEvil = calls.length;
    await assert.rejects(
      () =>
        picker.downloadItem({
          baseUrl: "https://evil.example.com/steal-token",
          filename: "x.jpg",
        }),
      /untrusted host/i,
    );
    assert.equal(calls.length, callsBeforeEvil);

    // Reject path traversal filename BEFORE calling fetch
    await assert.rejects(
      () =>
        picker.downloadItem({
          baseUrl: "https://lh3.googleusercontent.com/p/AF12345",
          filename: "../../etc/passwd",
        }),
      /invalid filename/i,
    );
    assert.equal(calls.length, callsBeforeEvil);

    const del = await picker.deleteSession("sess-1");
    assert.deepEqual(del, { deleted: true, sessionId: "sess-1" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDownloadUrl handles video and resized+crop modes and rejects HTTP", () => {
  assert.equal(
    buildDownloadUrl("https://lh3.googleusercontent.com/p/abc", "original_video"),
    "https://lh3.googleusercontent.com/p/abc=dv",
  );
  assert.equal(
    buildDownloadUrl("https://lh3.googleusercontent.com/p/abc", "resized", 800, 600, true),
    "https://lh3.googleusercontent.com/p/abc=w800-h600-c",
  );
  assert.throws(
    () => buildDownloadUrl("http://lh3.googleusercontent.com/p/abc", "original_image"),
    /only HTTPS/i,
  );
  assert.throws(() => sanitizeFilename("../bad.jpg", "image/jpeg"), /invalid filename/i);
});
