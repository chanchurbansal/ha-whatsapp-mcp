import assert from 'node:assert/strict';
import { ServerResponse } from 'node:http';
import test from 'node:test';
import { mcpHandler } from '../src/mcp.mjs';

test('Home Assistant webhook responses close the upstream connection', async () => {
  const handler = mcpHandler({}, console, {
    routes: async () => false,
    config: () => ({ native: true }),
    validate: () => null,
    discovery: () => 'https://ha.example.com/metadata',
  });
  const req = { method: 'POST', url: '/api/webhook/whatsapp_mcp_test', headers: {} };
  const res = new ServerResponse(req);
  await handler(req, res);
  assert.equal(res.statusCode, 401);
  assert.equal(res.getHeader('connection'), 'close');
  assert.match(res.getHeader('www-authenticate'), /resource_metadata/);
});
