#!/usr/bin/env node
import { startMcpServer } from "./mcp.ts";

startMcpServer().catch((err) => {
  const detail = err instanceof Error ? err.message : String(err);
  process.stderr.write(`google-photos-mcp fatal: ${detail}\n`);
  process.exit(1);
});
