import { describe, expect, it } from 'vitest';
import { createMcpServer } from '../../../src/infrastructure/mcp/server.js';

describe('MCP Server (read-only stdio)', () => {
  it('constructs the MCP server cleanly with default policies', () => {
    const server = createMcpServer();
    expect(server).toBeDefined();
  });
});
