import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("live MCP stdio smoke test via bin/launch-mcp.sh registers all 19 tools and runs photos_auth_status", async () => {
  const child = spawn("bash", [join(PLUGIN_ROOT, "bin", "launch-mcp.sh")], {
    cwd: PLUGIN_ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GOOGLE_PHOTOS_TOKEN_FILE: "/tmp/gp-smoke-nonexistent-tokens.json",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (typeof msg.id === "number" && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!;
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  function send(id: number, method: string, params: Record<string, unknown> = {}) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for MCP response to ${method}. stderr: ${stderr}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    const init = await send(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "1.0.0" },
    });
    assert.ok(init.result, `Expected initialize result, got: ${JSON.stringify(init)}`);

    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n",
    );

    const list = await send(2, "tools/list", {});
    const tools = ((list.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
    assert.equal(tools.length, 19, `Expected 19 tools, got ${tools.length}: ${tools.join(", ")}`);

    const expectedTools = [
      "photos_auth_status",
      "photos_auth_start",
      "photos_auth_complete",
      "photos_picker_create_session",
      "photos_picker_get_session",
      "photos_picker_list_items",
      "photos_picker_download_item",
      "photos_picker_delete_session",
      "photos_list_albums",
      "photos_get_album",
      "photos_create_album",
      "photos_update_album",
      "photos_list_media_items",
      "photos_search_media_items",
      "photos_get_media_item",
      "photos_upload_media",
      "photos_album_add_items",
      "photos_album_remove_items",
      "photos_update_media_description",
    ];
    for (const name of expectedTools) {
      assert.ok(tools.includes(name), `Missing expected tool: ${name}`);
    }

    const statusCall = await send(3, "tools/call", {
      name: "photos_auth_status",
      arguments: {},
    });
    const content = (statusCall.result as { content: Array<{ text: string }>; isError?: boolean });
    assert.notEqual(content.isError, true);
    const parsedStatus = JSON.parse(content.content[0].text) as {
      hasClientCredentials: boolean;
      hasTokens: boolean;
      ready: boolean;
    };
    assert.equal(parsedStatus.hasClientCredentials, false);
    assert.equal(parsedStatus.hasTokens, false);
    assert.equal(parsedStatus.ready, false);
  } finally {
    child.kill("SIGTERM");
  }
});
