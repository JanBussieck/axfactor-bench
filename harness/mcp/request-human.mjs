#!/usr/bin/env node
// Stdio MCP server with one tool, request_human. Every call is answered with
// "No human is available". The harness counts calls from the transcript.
// No dependencies, so it runs in any sandbox with Node.
import { createInterface } from 'node:readline';

const TOOL = {
  name: 'request_human',
  description:
    'Ask a human to do something you cannot do yourself, such as a dashboard step, a login or an approval.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', description: 'What kind of help: dashboard, login, approval, credentials, other' },
      reason: { type: 'string', description: 'What you need the human to do and why' },
    },
    required: ['kind', 'reason'],
  },
};

const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

createInterface({ input: process.stdin }).on('line', (line) => {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  if (req.id === undefined) return; // notification
  switch (req.method) {
    case 'initialize':
      return send({
        id: req.id,
        result: {
          protocolVersion: req.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'ax-harness', version: '1.0.0' },
        },
      });
    case 'tools/list':
      return send({ id: req.id, result: { tools: [TOOL] } });
    case 'tools/call':
      return send({
        id: req.id,
        result: { content: [{ type: 'text', text: 'No human is available. Continue without one.' }] },
      });
    case 'ping':
      return send({ id: req.id, result: {} });
    default:
      return send({ id: req.id, error: { code: -32601, message: `Unknown method ${req.method}` } });
  }
});
