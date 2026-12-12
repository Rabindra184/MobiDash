import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { IncomingMessage } from 'http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createLogger } from '@xenon-device-management/core';
import { extractCredential } from '../auth/credentials';
import type { PrincipalResolver, ResolveOutcome } from '../auth/PrincipalResolver';
import { recordAddressDenied } from '../auth/middleware';
import { can, type Principal } from '../auth/principal';
import type { AuditService } from '../audit/AuditService';
import { ANONYMOUS_ACTOR, actorOf, requestIp, withAuditContext } from '../audit/context';
import { instructionsFor, ToolRefusal, type McpCaller, type McpTool } from './tools';
import { hubOrigin, mcpChallenge } from '../oauth/rules';

const log = createLogger('McpEndpoint');

export interface McpEndpointOptions {
  resolver: PrincipalResolver;
  tools: McpTool[];
  hubVersion: string;
  audit?: AuditService;
  /** XENON_PUBLIC_URL: the origin the tools' URLs point at, and the one browser origin allowed. */
  publicUrl?: string;
  /** XENON_ALLOWED_ORIGINS: further browser origins allowed to call. */
  allowedOrigins: string[];
}

/**
 * `/xenon/mcp` (docs/adr/0030): the lab's tools for AI agents over MCP Streamable HTTP.
 * Stateless: each POST gets its own server and transport and no MCP session, so any Hub process
 * answers and a restart loses nothing. GET (a server stream) and DELETE (ending a session) are
 * 405: no tool sends server messages, and there is no session to end.
 *
 * It sits outside `/xenon/api`, so it does its own authentication: an explicit credential only
 * (an API key header or Bearer key, or an agent's OAuth access token as Bearer, ADR-0045), never
 * the dashboard cookie, which a browser would send with any page's request; nor a stream or
 * WebDriver token. A 401 names the protected-resource metadata (RFC 9728), where an agent learns
 * how to sign in. A request from a browser page of another
 * origin is refused before its credential is read: in open dev mode none stands in the way.
 * Tool calls run in the caller's audit context, so services record them as the caller.
 */
export function makeMcpRouter(options: McpEndpointOptions): Router {
  const router = Router();
  const allowed = new Set(
    [options.publicUrl, ...options.allowedOrigins]
      .filter((o): o is string => !!o)
      .map(originOf)
      .filter((o): o is string => !!o),
  );

  router.all('/', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === undefined) return next();
    const own = originOf(`${req.protocol}://${req.get('host') ?? ''}`);
    const theirs = originOf(origin);
    if (theirs && (allowed.has(theirs) || (allowed.size === 0 && theirs === own))) return next();
    res.status(403).json({ error: 'forbidden_origin' });
  });

  router.post('/', async (req: Request, res: Response) => {
    let principal: Principal | null;
    try {
      const outcome = await callerOf(options.resolver, req);
      if (outcome.denied) {
        // Not 401: signing in again would not help an agent on a refused network (ADR-0053).
        // The route opens no audit context of its own before a caller exists: record through ours.
        withAuditContext({ actor: ANONYMOUS_ACTOR, ip: requestIp(req), sink: options.audit }, () =>
          recordAddressDenied(req, outcome.orgId, '/xenon/mcp'),
        );
        res.status(403).json({ error: 'ip_not_allowed' });
        return;
      }
      principal = outcome.principal;
    } catch (err) {
      log.warn(`An MCP credential could not be checked: ${(err as Error).message}`);
      res.status(503).json({ error: 'unavailable' });
      return;
    }
    if (!principal) {
      // RFC 9728: where an agent finds how to sign in (ADR-0045). `invalid_token` when it sent
      // one, so a client refreshes or signs in again rather than retrying.
      const origin = hubOrigin(req, options.publicUrl);
      res.setHeader('WWW-Authenticate', mcpChallenge(origin, extractCredential(req) !== null));
      res.status(401).json({ error: 'unauthenticated' });
      return;
    }
    const caller: McpCaller = {
      principal,
      origin: originOf(options.publicUrl ?? '') ?? `${req.protocol}://${req.get('host')}`,
    };
    const tools = options.tools.filter(
      (t) => t.permission === null || can(principal!, t.permission),
    );
    const server = new McpServer(
      { name: 'xenon', version: options.hubVersion },
      { instructions: instructionsFor(tools) },
    );
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        {
          description: tool.description,
          inputSchema: tool.params.shape,
          annotations: tool.annotations,
        },
        (async (args: unknown) => runTool(tool, args, caller)) as any,
      );
    }
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    const ctx = { actor: actorOf(principal), ip: requestIp(req), sink: options.audit };
    try {
      await withAuditContext(ctx, async () => {
        await server.connect(transport);
        // The SDK reads `req.auth` as its own; nothing here sets it.
        await transport.handleRequest(req as unknown as IncomingMessage, res, req.body);
      });
    } catch (err) {
      log.error(`MCP request failed: ${(err as Error).message}`);
      if (!res.headersSent) res.status(500).json(rpcError(-32603, 'Internal server error'));
    }
  });

  router.all('/', (_req: Request, res: Response) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json(rpcError(-32000, 'Method not allowed.'));
  });

  return router;
}

/**
 * The caller of an MCP request: an explicit key credential, an agent's OAuth access token
 * (ADR-0045), or no credential at all in open dev mode. A cookie, a stream token or a WebDriver
 * token is no caller here.
 */
async function callerOf(resolver: PrincipalResolver, req: Request): Promise<ResolveOutcome> {
  const credential = extractCredential(req);
  if (
    credential &&
    credential.kind !== 'key' &&
    credential.kind !== 'invalid' &&
    credential.kind !== 'oauth_token'
  ) {
    // The cookie alone: treated as no credential at all, never as the signed-in user.
    if (credential.kind !== 'cookie') return { principal: null };
    return resolver.resolveOutcome(null);
  }
  return resolver.resolveOutcome(credential);
}

/** One tool call: its answer as JSON text, or a tool error. Never a protocol error. */
async function runTool(tool: McpTool, raw: unknown, caller: McpCaller) {
  const started = Date.now();
  let outcome = 'ok';
  try {
    const answer = await tool.run(raw ?? {}, caller);
    return { content: [{ type: 'text', text: JSON.stringify(answer ?? null) }] };
  } catch (err) {
    if (err instanceof ToolRefusal) {
      outcome = 'refused';
      return toolError(err.error, err.message);
    }
    outcome = 'failed';
    log.error(`MCP tool ${tool.name} failed: ${(err as Error)?.stack ?? err}`);
    return toolError('internal', 'The tool failed. The Hub log has the details.');
  } finally {
    // Never the arguments or the answer: either may hold a token or what a screen showed.
    log.info(
      `MCP ${tool.name} by ${caller.principal.actor.type}:${caller.principal.actor.id}: ${outcome} in ${Date.now() - started} ms`,
    );
  }
}

function toolError(error: string, message: string) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error, message }) }] };
}

function rpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
