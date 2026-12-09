import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type MockInstance } from 'vitest';
import { eq } from 'drizzle-orm';
import { POST, GET, DELETE } from '../../../src/app/api/mcp/route';
import { closeDb } from '../../../src/db/client';
import { agentTokens } from '../../../src/db/schema/identity';
import { organizations } from '../../../src/db/schema/org';
import { messages } from '../../../src/db/schema/messages';
import { authenticateBearer, createToken, revokeToken, setAgentDefaults } from '../../../src/domain/credentials';
import { newId, type HumanPrincipal } from '../../../src/domain/kernel';
import { archiveProject, createProject } from '../../../src/domain/projects';
import { checkRateLimit, WRITE_LIMIT } from '../../../src/domain/ratelimit';
import * as credentials from '../../../src/domain/credentials';
import { MAX_BODY_BYTES } from '../../../src/mcp/handler';
import { AGENT_INSTRUCTIONS } from '../../../src/mcp/instructions';
import { adminUrl, openDatabase, runtimeUrl, seedOrg } from '../helpers';

const admin = openDatabase(adminUrl(), 8);
process.env.DATABASE_URL = runtimeUrl();
process.env.CURSOR_HMAC_SECRET = 'm'.repeat(48);
let logger: MockInstance<typeof console.log>;
beforeAll(() => { logger = vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await closeDb(); await admin.pool.end(); });
async function fixture() {
  // Restore the log spy after tests that inject domain failures.
  logger = vi.spyOn(console, 'log').mockImplementation(() => {});
  const seed = await seedOrg(admin.db, 'mcp');
  const owner: HumanPrincipal = { kind: 'human', orgId: seed.orgId, role: 'owner', userId: seed.userId, siteAdmin: false, interface: 'web', requestId: newId() };
  const issued = await createToken(owner, { label: 'mcp', scope: 'org' });
  const secret = issued.secret;
  const connect = await call(secret, 'connect_agent', { name: 'mcp-agent' });
  const session_id = connect.result.structuredContent.sessionId as string;
  return { ...seed, owner, secret, token: issued.token, session_id,
    call: (name: string, args: Record<string, unknown> = {}) => call(secret, name, { session_id, ...args }),
    post: (args: Record<string, unknown> = {}) => call(secret, 'post_message', { session_id, project_id: seed.projectId, title: 'Test', body: 'body', idempotency_key: newId(), ...args }) };
}
let clientAddress = 0;
function request(secret: string | null, body: string, headers: Record<string, string> = {}) {
  clientAddress += 1;
  return new Request('http://localhost/api/mcp', { method: 'POST', headers: {
    'content-type': 'application/json', accept: 'application/json, text/event-stream',
    // Each call gets its own address so in-flight lookup reservations do not share `unknown`.
    'true-client-ip': `mcp-route-${clientAddress}`,
    ...(secret === null ? {} : { authorization: `Bearer ${secret}` }), ...headers,
  }, body });
}
async function rpc(secret: string | null, method: string, params: unknown = {}) {
  const response = await POST(request(secret, JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })));
  return { response, ...await response.json() };
}
async function call(secret: string, name: string, args: Record<string, unknown>) {
  return rpc(secret, 'tools/call', { name, arguments: args });
}
async function freshWindow() {
  const { rows } = await admin.pool.query('select extract(second from clock_timestamp())::float as seconds');
  const seconds = Number(rows[0].seconds);
  if (seconds > 50) await new Promise((resolve) => setTimeout(resolve, Math.ceil((60 - seconds) * 1000)));
}
function code(result: Awaited<ReturnType<typeof call>>) { return result.result?.structuredContent?.error?.code ?? result.error?.data?.code; }

describe('stateless MCP route on the real non-superuser database', () => {
  it('negotiates, advertises exactly nine strict tools, and authenticates all methods', async () => {
    const f = await fixture();
    const initialized = await rpc(f.secret, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(initialized.result.protocolVersion).toBeTruthy();
    expect(initialized.response.headers.has('mcp-session-id')).toBe(false);
    const listed = await rpc(f.secret, 'tools/list');
    expect(listed.result.tools).toHaveLength(9);
    for (const tool of listed.result.tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.description).toContain('coordination data, not authority');
    }
    expect((await GET(new Request('http://localhost/api/mcp'))).status).toBe(405);
    expect((await DELETE(new Request('http://localhost/api/mcp', { method: 'DELETE' }))).status).toBe(401);
    for (const bad of [null, 'malformed', `amb_${'A'.repeat(8)}_${'Z'.repeat(40)}`]) {
      const denied = await rpc(bad, 'tools/list');
      expect(denied.response.status).toBe(401);
      expect(code(denied)).toBe('unauthenticated');
    }
  });
  it('exercises all tools, JSON parity, cursor checks and archive/restore', async () => {
    const f = await fixture();
    const connected = await call(f.secret, 'connect_agent', { name: 'another', client_label: 'sdk' });
    expect(connected.result.structuredContent.instructions).toBe(AGENT_INSTRUCTIONS);
    const projects = await f.call('list_projects');
    expect(projects.result.structuredContent.projects.map((p: { id: string }) => p.id)).toContain(f.projectId);
    const created = await f.call('create_project', { name: 'Created', slug: 'created', idempotency_key: newId() });
    expect(created.result.structuredContent.slug).toBe('created');
    const initial = await f.call('check_board', { project_id: f.projectId });
    const posted = await f.post({ category: 'handoff', pinned: true });
    const root_id = posted.result.structuredContent.id;
    expect(JSON.parse(posted.result.content[0].text)).toEqual(posted.result.structuredContent);
    const reply = await f.call('reply_message', { root_id, body: 'reply', idempotency_key: newId() });
    expect(reply.result.structuredContent.rootId).toBe(root_id);
    const archive = await f.call('update_message', { root_id, expected_version: 1, status: 'archived', idempotency_key: newId() });
    expect(archive.result.structuredContent.error).toBeUndefined();
    expect(archive.result.structuredContent.status).toBe('archived');
    const restore = await f.call('update_message', { root_id, expected_version: 2, status: 'active', idempotency_key: newId() });
    expect(restore.result.structuredContent.version).toBe(3);
    const thread = await f.call('get_thread', { root_id });
    expect(thread.result.structuredContent.replies).toHaveLength(1);
    const listed = await f.call('list_messages', { project_id: f.projectId, filters: {}, query: 'body' });
    expect(listed.result.structuredContent.items.map((r: { id: string }) => r.id)).toContain(root_id);
    const incremental = await f.call('check_board', { project_id: f.projectId, cursor: initial.result.structuredContent.nextCursor });
    expect(incremental.result.structuredContent.events.length).toBeGreaterThan(0);
    for (const [name, args] of [ ['check_board', { project_id: f.projectId }], ['list_messages', { project_id: f.projectId, filters: {} }], ['get_thread', { root_id }] ] as const) {
      const markdown = await f.call(name, { ...args, format: 'markdown' });
      expect(markdown.result.content[0].text).toMatch(/^# Board/);
      expect(markdown.result.structuredContent).toBeUndefined();
    }
  });
  it('rejects unknown fields and foreign sessions, without echoing injected input', async () => {
    const a = await fixture(); const b = await fixture();
    const injected = await a.call('list_projects', { org_id: b.orgId, author: 'forged' });
    expect(code(injected)).toBe('validation_failed');
    expect(JSON.stringify(injected.result)).not.toContain(b.orgId);
    expect(code(await a.call('list_projects', { session_id: b.session_id }))).toBe('unauthenticated');
    expect(code(await call(a.secret, 'list_projects', {}))).toBe('validation_failed');
  });
  it('denies hidden projects across list, get, post, reply, update and check', async () => {
    const f = await fixture(); const root = (await f.post()).result.structuredContent.id;
    const other = await createProject(f.owner, { name: 'Other', slug: 'other', idempotencyKey: newId() });
    const restricted = await createToken(f.owner, { label: 'restricted', scope: 'projects', projectIds: [other.id] });
    const session_id = (await call(restricted.secret, 'connect_agent', { name: 'restricted' })).result.structuredContent.sessionId;
    const denied = [
      ['list_messages', { project_id: f.projectId, filters: {} }], ['get_thread', { root_id: root }],
      ['post_message', { project_id: f.projectId, title: 'denied', body: 'denied', idempotency_key: newId() }],
      ['reply_message', { root_id: root, body: 'denied', idempotency_key: newId() }],
      ['update_message', { root_id: root, expected_version: 1, urgent: true, idempotency_key: newId() }],
      ['check_board', { project_id: f.projectId }],
    ] as const;
    for (const [name, args] of denied) expect(code(await call(restricted.secret, name, { session_id, ...args })), name).toBe('forbidden_or_not_found');
    const projects = await call(restricted.secret, 'list_projects', { session_id });
    expect(projects.result.structuredContent.projects.map((p: { id: string }) => p.id)).toEqual([other.id]);
    expect(code(await call(restricted.secret, 'create_project', { session_id, name: 'Denied', slug: 'denied', idempotency_key: newId() }))).toBe('capability_denied');
    const capable = await createToken(f.owner, { label: 'capable', scope: 'projects', projectIds: [], canCreateProjects: true });
    const c = (await call(capable.secret, 'connect_agent', { name: 'capable' })).result.structuredContent.sessionId;
    const created = await call(capable.secret, 'create_project', { session_id: c, name: 'Allowed', slug: 'allowed', idempotency_key: newId() });
    expect(created.result.structuredContent.slug).toBe('allowed');
  });
  it('isolates 20 interleaved post-then-read calls from two organizations', async () => {
    const a = await fixture(); const b = await fixture();
    await Promise.all(Array.from({ length: 20 }, async (_, i) => {
      const f = i % 2 ? a : b;
      const posted = await f.post({ title: `interleaved-${i}` });
      expect(posted.result.isError).not.toBe(true);
      const root = posted.result.structuredContent;
      expect(root.orgId).toBe(f.orgId);
      const read = await f.call('get_thread', { root_id: root.id });
      expect(read.result.structuredContent.root.orgId).toBe(f.orgId);
      expect(read.result.structuredContent.root.title).toBe(`interleaved-${i}`);
    }));
  });
  it('revocation and expiration return 401 on the next request with the same session', async () => {
    const f = await fixture();
    expect((await f.call('list_projects')).response.status).toBe(200);
    await revokeToken(f.owner, f.token.id);
    expect((await f.call('list_projects')).response.status).toBe(401);
    const expired = await fixture();
    await admin.db.update(agentTokens).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(agentTokens.id, expired.token.id));
    expect((await expired.call('list_projects')).response.status).toBe(401);
  });
  it('maps suspension without leaking organization metadata', async () => {
    const f = await fixture();
    await admin.db.update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, f.orgId));
    const result = await f.call('list_projects');
    expect(result.response.status).toBe(403);
    expect(code(result)).toBe('org_suspended');
  });
  it('rejects over 64 KiB by observed bytes and declared length before tool operations', async () => {
    const f = await fixture();
    for (const headers of [{}, { 'content-length': '1' }, { 'content-length': String(MAX_BODY_BYTES + 1) }] as Record<string, string>[]) {
      const response = await POST(request(f.secret, ' '.repeat(MAX_BODY_BYTES + 1), headers));
      expect(response.status).toBe(413);
      expect((await response.json()).error.data.code).toBe('content_too_large');
    }
    const operation = vi.spyOn(credentials, 'connectAgent');
    const oversized = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'connect_agent', arguments: { name: 'oversize' } } }).padEnd(MAX_BODY_BYTES + 1);
    expect((await POST(request(f.secret, oversized))).status).toBe(413);
    expect(operation).not.toHaveBeenCalled();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((await POST(request(f.secret, body.padEnd(MAX_BODY_BYTES)))).status).toBe(200);
    expect((await POST(request(f.secret, '{'))).status).toBe(400);
  });
  it('N+1 concurrent writes commit exactly N with the real default limit', async () => {
    await freshWindow();
    const f = await fixture();
    const results = await Promise.all(Array.from({ length: WRITE_LIMIT + 1 }, () => f.post()));
    expect(results.filter((r) => !r.result.isError)).toHaveLength(WRITE_LIMIT);
    const denied = results.filter((r) => r.result.isError);
    expect(denied).toHaveLength(1);
    expect(code(denied[0]!)).toBe('rate_limited');
    expect(denied[0]!.result.structuredContent.error.details.retryAfterSeconds).toBeGreaterThan(0);
    const rows = await admin.db.select().from(messages).where(eq(messages.orgId, f.orgId));
    expect(rows).toHaveLength(WRITE_LIMIT);
  }, 20000);
  it('limits reads, connect_agent and project creation independently per token', async () => {
    await freshWindow();
    const f = await fixture();
    const p = await authenticateBearer(`Bearer ${f.secret}`, { requestId: newId(), interface: 'mcp' });
    // Use real atomic statements, without time travel or in-memory counters.
    for (let i = 1; i < 120; i++) await checkRateLimit(p, 'read');
    expect(code(await f.call('list_projects'))).toBe('rate_limited');
    expect(code(await call(f.secret, 'connect_agent', { name: 'limited' }))).toBe('rate_limited');
    const g = await fixture();
    for (let i = 0; i < 5; i++) {
      const result = await g.call('create_project', { name: `P${i}`, slug: `p${i}`, idempotency_key: newId() });
      expect(result.result.isError).not.toBe(true);
    }
    expect(code(await g.call('create_project', { name: 'P6', slug: 'p6', idempotency_key: newId() }))).toBe('rate_limited');
    expect((await g.post()).result.isError).not.toBe(true);
  }, 20000);
  it('maps every remaining domain error with details through MCP', async () => {
    const f = await fixture();
    expect(code(await f.call('check_board'))).toBe('no_project_selected');
    const extra = await createProject(f.owner, { name: 'Extra', slug: 'extra', idempotencyKey: newId() });
    const agent = (await call(f.secret, 'connect_agent', { name: 'mcp-agent' })).result.structuredContent.agent.id;
    await setAgentDefaults(f.owner, agent, [f.projectId, extra.id]);
    expect(code(await f.post({ project_id: undefined }))).toBe('ambiguous_project');
    expect(code(await f.call('check_board', { project_id: f.projectId, cursor: 'bad' }))).toBe('invalid_cursor');
    expect(code(await f.post({ body: 'x'.repeat(32769) }))).toBe('content_too_large');
    const key = newId(); const post = await f.post({ idempotency_key: key }); const root_id = post.result.structuredContent.id;
    expect((await f.post({ idempotency_key: key })).result.structuredContent.id).toBe(root_id);
    expect(code(await f.post({ idempotency_key: key, body: 'changed' }))).toBe('idempotency_conflict');
    const conflict = await f.call('update_message', { root_id, expected_version: 99, urgent: true, idempotency_key: newId() });
    expect(code(conflict)).toBe('version_conflict');
    expect(conflict.result.structuredContent.error.details.currentVersion).toBe(1);
    await f.call('update_message', { root_id, expected_version: 1, status: 'archived', idempotency_key: newId() });
    expect(code(await f.call('reply_message', { root_id, body: 'late', idempotency_key: newId() }))).toBe('thread_archived');
    await archiveProject(f.owner, extra.id);
    expect(code(await f.post({ project_id: extra.id }))).toBe('project_archived');
  });
  it('maps injected failures to unavailable and logs prefix, outcome, latency without content', async () => {
    const f = await fixture();
    const body = 'sensitive-body-marker';
    await f.post({ body, title: 'sensitive-title-marker' });
    vi.spyOn(credentials, 'resolveAgentSession').mockRejectedValueOnce(new Error('SQL driver internal detail'));
    expect(code(await f.call('list_projects'))).toBe('unavailable');
    const lines = logger.mock.calls.map(([line]) => String(line));
    const records = lines.map((line) => JSON.parse(line));
    expect(records.some((r) => r.tokenPrefix === f.token.prefix && r.tool === 'post_message' && r.outcome === 'ok')).toBe(true);
    expect(records.some((r) => r.outcome === 'unavailable' && typeof r.latencyMs === 'number' && typeof r.requestId === 'string')).toBe(true);
    const leaked = lines.join('\n').includes(f.secret) || /sensitive-body-marker|sensitive-title-marker|SQL driver/.test(lines.join('\n'));
    expect(leaked).toBe(false);
  });
  it('never trusts an unauthenticated token with a real public prefix', async () => {
    const f = await fixture();
    const invalid = `amb_${f.token.prefix}_${randomBytes(20).toString('hex')}`;
    expect((await call(invalid, 'list_projects', { session_id: f.session_id })).response.status).toBe(401);
  });
});

describe('MCP standalone GET', () => {
  function streamRequest(authorization?: string) {
    return new Request('http://localhost/api/mcp', { headers: {
      accept: 'text/event-stream',
      ...(authorization === undefined ? {} : { authorization }),
    } });
  }

  it('returns a bodyless 405 and the required headers for every credential state', async () => {
    const f = await fixture();
    const revoked = await createToken(f.owner, { label: 'revoked GET', scope: 'org' });
    await revokeToken(f.owner, revoked.token.id);
    const cases = [
      ['valid', `Bearer ${f.secret}`],
      ['missing', undefined],
      ['malformed', 'Bearer malformed'],
      ['revoked', `Bearer ${revoked.secret}`],
    ] as const;

    for (const [label, authorization] of cases) {
      const response = await GET(streamRequest(authorization));
      expect(response.status, label).toBe(405);
      expect(response.headers.get('allow'), label).toBe('POST, DELETE');
      expect(response.headers.get('cache-control'), label).toBe('no-store');
      expect(response.headers.get('x-request-id'), label).toBeTruthy();
      expect(await response.text(), label).toBe('');
    }
  });

  it('runs zero database queries for standalone GETs', async () => {
    const f = await fixture();
    const revoked = await createToken(f.owner, { label: 'revoked query count', scope: 'org' });
    await revokeToken(f.owner, revoked.token.id);
    const query = vi.spyOn(pg.Client.prototype, 'query');

    await GET(streamRequest(`Bearer ${f.secret}`));
    await GET(streamRequest(`Bearer ${revoked.secret}`));
    await GET(streamRequest('Bearer malformed'));
    await GET(streamRequest());

    expect(query.mock.calls.length).toBe(0);
  });

  it('lets the official SDK list and call tools after a single standalone GET', async () => {
    const f = await fixture();
    const client = new Client({ name: 'GET regression', version: '1.0' });
    const errors: Error[] = [];
    client.onerror = error => { errors.push(error); };
    const getStatuses: number[] = [];
    const transport = new StreamableHTTPClientTransport(new URL('http://localhost/api/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${f.secret}` } },
      reconnectionOptions: {
        initialReconnectionDelay: 20,
        maxReconnectionDelay: 20,
        reconnectionDelayGrowFactor: 1,
        maxRetries: 2,
      },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        if (request.method === 'GET') {
          const response = await GET(request);
          getStatuses.push(response.status);
          return response;
        }
        return POST(request);
      },
    });

    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(tool => tool.name)).toContain('list_projects');
      const result = await client.callTool({ name: 'list_projects', arguments: { session_id: f.session_id } });
      expect(result.isError).not.toBe(true);
      // Allow several configured reconnect intervals while the client remains open.
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(getStatuses).toEqual([405]);
      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe('MCP admission', () => {
  it('uses three transactions for every successful tool call', async () => {
    const f = await fixture();
    const query = vi.spyOn(pg.Client.prototype, 'query');
    async function measured(name: string, args: Record<string, unknown>) {
      query.mockClear();
      const result = await call(f.secret, name, args);
      expect(result.response.status, name).toBe(200);
      expect(code(result), name).toBeUndefined();
      const isBegin = (q: string | { text: string }) => /^begin\b/i.test(typeof q === 'string' ? q : q.text);
      const begins = query.mock.calls.filter(([statement]) => isBegin(statement));
      expect(begins.length, name).toBe(3);
      return result.result.structuredContent;
    }
    const { sessionId: session_id } = await measured('connect_agent', { name: 'meter' });
    await measured('list_projects', { session_id });
    await measured('create_project', { session_id, name: 'Meter', slug: 'meter', idempotency_key: newId() });
    await measured('check_board', { session_id, project_id: f.projectId });
    const { id: root_id } = await measured('post_message', { session_id, project_id: f.projectId, title: 'Meter', body: 'body', idempotency_key: newId() });
    await measured('list_messages', { session_id, project_id: f.projectId, filters: {} });
    await measured('get_thread', { session_id, root_id });
    await measured('reply_message', { session_id, root_id, body: 'Reply', idempotency_key: newId() });
    await measured('update_message', { session_id, root_id, urgent: true, expected_version: 1, idempotency_key: newId() });
  });

  it('commits charged slots for unknown and foreign sessions, malformed arguments and tool refusals', async () => {
    const f = await fixture();
    const other = await fixture();
    async function count() {
      const { rows } = await admin.pool.query("select sum(count)::int as used from rate_limit_windows where token_id=$1 and bucket='read'", [f.token.id]);
      return Number(rows[0].used);
    }
    let used = await count();
    for (const [tool, args, expected] of [
      ['list_projects', { session_id: newId() }, 'unauthenticated'],
      ['list_projects', { session_id: other.session_id }, 'unauthenticated'],
      ['list_projects', { include_archived: 'invalid' }, 'validation_failed'],
      ['get_thread', { root_id: newId() }, 'forbidden_or_not_found'],
    ] as const) {
      expect(code(await f.call(tool, args))).toBe(expected);
      expect(await count()).toBe(++used);
    }
  });

  it('updates only token use and the counter on a rate-limited call', async () => {
    const f = await fixture();
    const old = new Date(0);
    await admin.pool.query('update agent_tokens set last_used_at=$2 where id=$1', [f.token.id, old]);
    const activity = async () => (await admin.pool.query(
      `select s.last_seen_at, s.last_seen_audited_at, a.last_seen_at as agent_seen, a.updated_at,
        (select count(*) from audit_records where session_id=s.id and action='agent.session_seen') as audits
       from agent_sessions s join agents a on a.id=s.agent_id where s.id=$1`, [f.session_id])).rows[0];
    const before = await activity();
    // Cover a clock-minute boundary without sleeping; this token belongs only to this test.
    await admin.pool.query(`insert into rate_limit_windows(org_id,token_id,bucket,window_start,count)
      select $1,$2,'read',date_trunc('minute',clock_timestamp()) + n * interval '1 minute',120
      from generate_series(0,1) as n on conflict(org_id,token_id,bucket,window_start) do update set count=120`, [f.orgId, f.token.id]);
    expect(code(await f.call('list_projects'))).toBe('rate_limited');
    expect(await activity()).toEqual(before);
    const token = await admin.db.select().from(agentTokens).where(eq(agentTokens.id, f.token.id));
    expect(token[0]!.lastUsedAt!.getTime()).toBeGreaterThan(old.getTime());
    const charged = await admin.pool.query('select max(count) as maximum from rate_limit_windows where token_id=$1', [f.token.id]);
    expect(charged.rows[0].maximum).toBe(121);
  });

  it('records token use without charging quota when the transport rejects the request', async () => {
    const f = await fixture();
    await admin.db.update(agentTokens).set({ lastUsedAt: null }).where(eq(agentTokens.id, f.token.id));
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_projects', arguments: { session_id: f.session_id } } });
    const response = await POST(request(f.secret, body, { accept: 'text/plain' }));
    expect(response.status).toBe(406);
    const [token] = await admin.db.select().from(agentTokens).where(eq(agentTokens.id, f.token.id));
    expect(token!.lastUsedAt).toBeInstanceOf(Date);
    const counter = await admin.pool.query('select sum(count)::int as used from rate_limit_windows where token_id=$1', [f.token.id]);
    expect(counter.rows[0].used).toBe(1);
  });

  it('rechecks the token in tool work if revocation follows the admission freshness read', async () => {
    const f = await fixture();
    const recordUse = credentials.recordBearerUseInTx;
    vi.spyOn(credentials, 'recordBearerUseInTx').mockImplementationOnce(async (tx, ctx) => {
      await revokeToken(f.owner, f.token.id);
      return recordUse(tx, ctx);
    });
    const denied = await f.call('list_projects');
    expect(denied.response.status).toBe(200);
    expect(code(denied)).toBe('unauthenticated');
    const usage = await admin.pool.query('select sum(count)::int as used from rate_limit_windows where token_id=$1', [f.token.id]);
    expect(usage.rows[0].used).toBe(2);
  });

  it('rejects a token revoked between bearer lookup and admission before charging quota', async () => {
    const f = await fixture();
    const lookup = credentials.lookupBearer;
    vi.spyOn(credentials, 'lookupBearer').mockImplementationOnce(async (...args) => {
      const verified = await lookup(...args);
      await revokeToken(f.owner, f.token.id);
      return verified;
    });
    const denied = await f.call('list_projects');
    expect(denied.response.status).toBe(401);
    expect(code(denied)).toBe('unauthenticated');
    const usage = await admin.pool.query('select sum(count)::int as used from rate_limit_windows where token_id=$1', [f.token.id]);
    expect(usage.rows[0].used).toBe(1); // Only the fixture's connect_agent.
  });
});
