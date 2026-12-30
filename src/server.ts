import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { type AgyOrchestrator } from "./agy.js";
import { type AuthManager } from "./auth.js";
import { CommandJobManager } from "./command-jobs.js";
import { type BridgeConfig } from "./config.js";
import { createMcpServer } from "./tools.js";

const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_MCP_BODY_BYTES) {
      throw new Error("Request body exceeds 2 MB limit");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? JSON.parse(raw) : undefined;
}

export function createBridgeHttpServer(deps: {
  config: BridgeConfig;
  auth: AuthManager;
  agy: AgyOrchestrator;
  commandJobs?: CommandJobManager;
}): http.Server {
  const { config, auth, agy } = deps;
  const commandJobs = deps.commandJobs ?? new CommandJobManager(config);

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", config.publicBaseUrl);
    const pathname = url.pathname;
    const method = req.method ?? "GET";
    res.on("finish", () => {
      if (pathname !== "/healthz") {
        console.log(`[http] ${method} ${pathname} -> ${res.statusCode}`);
      }
    });

    try {
      if ((method === "GET" || method === "HEAD") && pathname === "/healthz") {
        const payload = JSON.stringify({ ok: true, service: "agy-mcp-bridge" });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "Content-Length": Buffer.byteLength(payload),
        });
        res.end(method === "HEAD" ? undefined : payload);
        return;
      }

      if (await auth.handleHttp(req, res)) {
        return;
      }

      if (pathname === "/mcp") {
        const identity = await auth.authenticateRequest(req);
        if (!identity) {
          sendJson(
            res,
            401,
            { error: "unauthorized", error_description: "Valid Bearer token or OAuth JWT required" },
            {
              "WWW-Authenticate": `Bearer resource_metadata="${config.publicBaseUrl}/.well-known/oauth-protected-resource"`,
            },
          );
          return;
        }

        if (method === "POST") {
          const body = await readJsonBody(req);
          const mcpServer = createMcpServer({ config, agy, identity, commandJobs });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          res.on("close", () => {
            void transport.close();
            void mcpServer.close();
          });
          await mcpServer.connect(transport);
          await transport.handleRequest(req, res, body);
          return;
        }

        if (method === "GET" || method === "DELETE") {
          sendJson(res, 405, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Method not allowed in stateless MCP mode" },
            id: null,
          });
          return;
        }
      }

      sendJson(res, 404, { error: "not_found" });
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : "Internal server error";
        sendJson(res, 500, { error: "internal_error", message });
      } else {
        res.end();
      }
    }
  });
}
