#!/usr/bin/env node
// Tiny MCP client for testing: node scripts/call.mjs <tool> [jsonArgs]
//   node scripts/call.mjs list                      -> list tools
//   node scripts/call.mjs toledo_login_start
//   node scripts/call.mjs toledo_list_contents '{"course_id":"_123_1"}'
// Env: MCP_URL (default http://localhost:8787/mcp), MCP_TOKEN (required)
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const [, , tool = 'list', rawArgs = '{}'] = process.argv;
const url = new URL(process.env.MCP_URL ?? 'http://localhost:8787/mcp');
const token = process.env.MCP_TOKEN;
if (!token) {
  console.error('Set MCP_TOKEN');
  process.exit(2);
}

const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
const client = new Client({ name: 'toledo-mcp-cli', version: '0.1.0' });
await client.connect(transport);
try {
  if (tool === 'list') {
    const { tools } = await client.listTools();
    for (const t of tools) console.log(`${t.name}: ${t.description}`);
  } else {
    const res = await client.callTool({ name: tool, arguments: JSON.parse(rawArgs) }, undefined, { timeout: 120_000 });
    if (res.isError) console.log('[isError]');
    for (const c of res.content) console.log(c.type === 'text' ? c.text : `[${c.type} ${c.mimeType ?? ''} ${c.data?.length ?? 0} b64 chars]`);
  }
} finally {
  await client.close();
}
