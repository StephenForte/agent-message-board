import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { lookupBearer, recordBearerUseInTx } from '../domain/credentials';
import { DomainError, withOrgTx, type AgentPrincipal } from '../domain/kernel';
import { requestId } from '../lib/log';
import { publicClientAddress } from '../lib/public-rate-limit';
import { errorResult } from './results';
import { admitTool, createMcpServer } from './tools';

export const MAX_BODY_BYTES = 65536;
function failure(error: unknown, status: number, id: string, extraHeaders?: Record<string, string>): Response {
  const result = errorResult(error);
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000,
    message: (result.structuredContent!.error as { message: string }).message, data: result.structuredContent!.error } },
  { status, headers: { 'x-request-id': id, 'Cache-Control': 'no-store', ...extraHeaders } });
}
function authFailure(error: unknown, id: string): Response {
  const retryAfter = error instanceof DomainError && typeof error.details.retryAfterSeconds === 'number'
    ? { 'Retry-After': String(error.details.retryAfterSeconds) } : undefined;
  const status = error instanceof DomainError && error.code === 'unauthenticated' ? 401
    : error instanceof DomainError && error.code === 'org_suspended' ? 403
    : error instanceof DomainError && error.code === 'rate_limited' ? 429
    : 503;
  const headers = status === 429 || (status === 503 && retryAfter) ? retryAfter : undefined;
  return failure(error, status, id, headers);
}
/** Enforce the cap on observed bytes, including absent or dishonest Content-Length. */
async function readBody(request: Request): Promise<unknown> {
  const declared = request.headers.get('content-length');
  if (declared && Number(declared) > MAX_BODY_BYTES) throw new DomainError('content_too_large');
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_BODY_BYTES) { void reader.cancel().catch(() => {}); throw new DomainError('content_too_large'); }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new DomainError('validation_failed'); }
}
export async function handleMcpRequest(request: Request): Promise<Response> {
  const id = requestId(request.headers.get('x-request-id'));
  // This stateless endpoint does not offer a standalone SSE stream.
  if (request.method === 'GET') {
    return new Response(null, {
      status: 405,
      headers: { Allow: 'POST, DELETE', 'Cache-Control': 'no-store', 'x-request-id': id },
    });
  }

  const authorization = request.headers.get('authorization');
  const failAuth = (error: unknown) => authFailure(error, id);
  let principal: AgentPrincipal;
  try {
    principal = await lookupBearer(authorization, {
      requestId: id, interface: 'mcp', clientAddress: publicClientAddress(request.headers),
    });
  }
  catch (error) { return failAuth(error); }

  // A dispatched call records token use in admission. Other HTTP/MCP requests
  // still authenticate and record it once, including malformed requests and batches.
  let needsUse = true;
  async function finishAuthentication() {
    if (needsUse) {
      principal = await withOrgTx(principal, recordBearerUseInTx);
      needsUse = false;
    }
  }
  let parsedBody: unknown;
  if (request.method === 'POST') {
    try { parsedBody = await readBody(request); }
    catch (error) {
      try { await finishAuthentication(); } catch (authError) { return failAuth(authError); }
      return failure(error, error instanceof DomainError && error.code === 'content_too_large' ? 413 : 400, id);
    }
  }
  if (Array.isArray(parsedBody) && parsedBody.length > 1) {
    try { await finishAuthentication(); } catch (error) { return failAuth(error); }
  }
  let denied: Response | undefined;
  const prefix = /^Bearer amb_([A-Za-z0-9]{8})_/i.exec(authorization!)![1]!;
  const server = createMcpServer(principal, prefix, (name, input) => {
    const recordUse = needsUse;
    needsUse = false;
    return admitTool(principal, name, input, recordUse, error => { denied = failAuth(error); });
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request, { parsedBody });
    try { await finishAuthentication(); } catch (error) { return failAuth(error); }
    if (denied) return denied;
    response.headers.set('x-request-id', id);
    response.headers.set('Cache-Control', 'no-store');
    return response;
  } catch (error) {
    try { await finishAuthentication(); } catch (authError) { return failAuth(authError); }
    return denied ?? failure(error, 503, id);
  } finally { await server.close(); }
}
