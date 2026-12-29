import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolDefinition, ToolCall, McpServerConfig } from '../types';
import { ToolResult } from '../agent/arzeno/types';
import { log, logError } from '../utils/Logger';
import { agentCommand, agentEnv } from '../agent/AgentRuntime';

export interface McpTool {
  name: string;
  description: string;
  parameters: Record<string, any>;
  serverId: string;
  deferred: boolean;
}

/** A server with more tools than this is deferred unless its exposure says otherwise. */
export const MCP_AUTO_DEFER_ABOVE = 8;

export class McpBridge {
  private clients = new Map<string, Client>();
  private tools = new Map<string, McpTool>();

  constructor(private servers: McpServerConfig[]) {}

  async start(): Promise<void> {
    for (const server of this.servers) {
      if (!server.enabled) continue;
      try {
        const transport = server.url ? this.remote(server) : this.local(server);
        const client = new Client({ name: server.name, version: '1.0.0' });
        await client.connect(transport);

        const response = await client.listTools();
        const deferred = server.exposure === 'deferred' || (server.exposure !== 'direct' && response.tools.length > MCP_AUTO_DEFER_ABOVE);
        for (const tool of response.tools) {
          const mcpTool: McpTool = {
            name: tool.name,
            description: tool.description || `MCP tool from ${server.name}`,
            parameters: (tool.inputSchema as Record<string, any>) || { type: 'object', properties: {} },
            serverId: server.id,
            deferred
          };
          this.tools.set(mcpTool.name, mcpTool);
        }
        this.clients.set(server.id, client);
        log(`[MCP] Connected to server "${server.name}" (${server.id})`);
      } catch (error: any) {
        logError(`[MCP] Failed to connect to server "${server.name}"`, error);
      }
    }
  }

  private local(server: McpServerConfig) {
    // On the server, MCP servers run as the agent's user like its shell commands (VS Code, desktop: unchanged).
    const launch = agentCommand(server.command, server.args || []);
    return new StdioClientTransport({
      command: launch.command,
      args: launch.args,
      env: Object.fromEntries(Object.entries(agentEnv({ ...process.env, ...server.env })).filter(([_, v]) => v !== undefined)) as Record<string, string>
    });
  }

  private remote(server: McpServerConfig) {
    const url = new URL(server.url!.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('The address must start with https:// or http://.');
    return new StreamableHTTPClientTransport(url, { requestInit: { headers: server.headers || {} } });
  }

  getTools(): ToolDefinition[] {
    return Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      ...(tool.deferred ? { deferred: true } : {})
    }));
  }

  async executeTool(toolCall: ToolCall): Promise<ToolResult | undefined> {
    const mcpTool = this.tools.get(toolCall.name);
    if (!mcpTool) {
      return undefined; // Fall through to built-in ToolExecutor
    }

    const client = this.clients.get(mcpTool.serverId);
    if (!client) {
      return {
        success: false,
        output: `MCP server "${mcpTool.serverId}" is not connected. Check server configuration.`
      };
    }

    try {
      const result = await client.callTool({ name: toolCall.name, arguments: toolCall.parameters });
      const contentItems: any[] = Array.isArray(result.content)
        ? result.content
        : [result.content];
      const content = contentItems
        ?.map((item) => item.type === 'text' ? item.text : JSON.stringify(item))
        .join('\n') || 'No content returned';
      return {
        success: !result.isError,
        output: content,
        change: undefined
      };
    } catch (error: any) {
      return {
        success: false,
        output: `MCP tool call failed: ${error?.message || 'unknown error'}`
      };
    }
  }

  async dispose(): Promise<void> {
    for (const [serverId, client] of this.clients) {
      try {
        await client.close();
        this.clients.delete(serverId);
      } catch (error: any) {
        logError(`[MCP] Failed to close server "${serverId}"`, error);
      }
    }
    this.tools.clear();
  }
}

