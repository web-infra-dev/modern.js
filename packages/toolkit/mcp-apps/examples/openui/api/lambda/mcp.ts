import { McpServer } from '@modelcontextprotocol/server';
import { createOpenUITools } from '@modern-js/mcp-apps/openui';
import {
  createBffHandlers,
  registerUiResources,
} from '@modern-js/mcp-apps/server';
import { example, library } from '../../shared/product';

const registerOpenUI = createOpenUITools({ library, examples: [example] });

async function createServer(request: Request) {
  const server = new McpServer({ name: 'openui', version: '1.0.0' });
  const views = await registerUiResources(server, { request });
  registerOpenUI(server, views.product);
  return server;
}

export const { POST, GET, DELETE } = createBffHandlers(createServer);
