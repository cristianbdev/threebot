import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMcpServers, sanitizeView, toT3Entry, viewServer } from './mcp-servers.mts';
import { createMcpRoutes } from './routes/mcp.mts';

const SECRET = 'sk-never-shown-123';

/** A T3 that stores sensitive values apart and answers with them redacted, like T3 Code does. */
function fakeT3(initial: Record<string, any> = {}) {
  const vault = new Map<string, string>();
  const calls: { tag: string; payload: any }[] = [];
  let settings: any = { mcpServers: {}, projectSettingsOverrides: {}, ...initial };
  const redact = (servers: any) => JSON.parse(JSON.stringify(servers ?? {}), (key, value) =>
    value && typeof value === 'object' && value.sensitive === true ? { ...value, value: '', valueRedacted: true } : value);
  const keep = (key: string, variable: any) => {
    if (!variable?.sensitive) return;
    if (variable.valueRedacted && !variable.value) return;
    vault.set(key, variable.value);
  };
  const wire = () => ({ ...settings, mcpServers: redact(settings.mcpServers), projectSettingsOverrides: Object.fromEntries(Object.entries(settings.projectSettingsOverrides).map(([id, entry]: [string, any]) => [id, { ...entry, mcpServers: redact(entry.mcpServers) }])) });
  const rpc = async (tag: string, payload: any) => {
    calls.push({ tag, payload });
    if (tag === 'server.getSettings') return wire();
    if (tag === 'server.updateSettings') {
      for (const [name, entry] of Object.entries(payload.patch.mcpServers ?? {}) as [string, any][]) {
        if (entry === null) { delete settings.mcpServers[name]; continue; }
        for (const variable of [...(entry.transport.env ?? []), ...(entry.transport.headers ?? [])]) keep(`${name}/${variable.name}`, variable);
        settings.mcpServers[name] = entry;
      }
      for (const [id, entry] of Object.entries(payload.patch.projectSettingsOverrides ?? {})) settings.projectSettingsOverrides[id] = entry;
      return wire();
    }
    if (tag === 'tools.list') return { mcpServers: [{ name: 'docs', summary: 'https://docs.test/mcp', definedBy: 'settings', settingsEnabled: true, enabled: false }], skills: [] };
    if (tag === 'provider.mcpSignIn.start') return { authorizationUrl: 'https://auth.test/approve', signedInAt: null };
    if (tag === 'provider.mcpSignIn.complete') throw new Error(JSON.stringify({ _tag: 'ProviderMcpSignInError', server: 'docs', detail: 'The agent session has ended. Send a message, then sign in again.' }));
    throw new Error(`unknown ${tag}`);
  };
  return { rpc, vault, calls, get settings() { return settings; } };
}

test('a secret goes to T3 as sensitive and only ever comes back as stored', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const saved = await mcp.save('docs', { url: 'https://docs.test/mcp', headers: { Authorization: { secret: `Bearer ${SECRET}` }, 'X-Team': 'blue' } });
  assert.deepEqual(saved.servers.docs, { enabled: true, url: 'https://docs.test/mcp', headers: { Authorization: { stored: true }, 'X-Team': 'blue' } });
  assert.equal(t3.vault.get('docs/Authorization'), `Bearer ${SECRET}`);
  const sent = t3.calls.find((call) => call.tag === 'server.updateSettings')!.payload.patch.mcpServers.docs.transport.headers;
  assert.deepEqual(sent[0], { name: 'Authorization', value: `Bearer ${SECRET}`, sensitive: true });
  // Keeping it sends T3's own "keep" marker, never a value.
  await mcp.save('docs', { url: 'https://docs.test/mcp', enabled: false, headers: { Authorization: { stored: true } } });
  assert.deepEqual(t3.settings.mcpServers.docs.transport.headers[0], { name: 'Authorization', value: '', sensitive: true, valueRedacted: true });
  assert.equal(t3.vault.get('docs/Authorization'), `Bearer ${SECRET}`);
  const listed = await mcp.list();
  assert.equal(JSON.stringify(listed).includes(SECRET), false);
  assert.equal(listed.servers.docs.enabled, false);
  // "Keep" for a secret that was never stored is refused, so nothing blank replaces it.
  await assert.rejects(mcp.save('docs', { url: 'https://docs.test/mcp', headers: { Other: { stored: true } } }), /No secret is stored for Other/);
});

test('stdio servers, removal and names follow T3 rules', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  const saved = await mcp.save('tracker', { command: 'npx', args: ['-y', 'tracker-mcp'], env: { TRACKER_TOKEN: { secret: SECRET }, REGION: 'eu' } });
  assert.deepEqual(saved.servers.tracker, { enabled: true, command: 'npx', args: ['-y', 'tracker-mcp'], env: { TRACKER_TOKEN: { stored: true }, REGION: 'eu' } });
  await assert.rejects(mcp.save('Bad Name', { command: 'x' }), /lowercase/);
  await assert.rejects(mcp.save('t3-code', { command: 'x' }), /reserved for T3 Code/);
  await assert.rejects(mcp.save('bad-args', { command: 'x', args: 'nope' as any }), /list of text/);
  await assert.rejects(mcp.save('bad-env', { command: 'x', env: ['A'] as any }), /name and value pairs/);
  await assert.rejects(mcp.save('both', { command: 'x', url: 'https://x.test' }), /either a command or a URL/);
  await assert.rejects(mcp.save('both', { url: 'ftp://x.test' }), /http/);
  assert.deepEqual((await mcp.save('tracker', null)).servers, {});
});

test('per-project entries add, switch and inherit, keeping the rest of the project entry', async () => {
  const t3 = fakeT3({ mcpServers: { docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [] } } }, projectSettingsOverrides: { 'project-main': { defaultRuntimeMode: 'full-access', mcpServers: {} } } });
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual((await mcp.saveProject('project-main', 'docs', { enabled: false })).servers, { docs: { enabled: false } });
  assert.equal(t3.settings.projectSettingsOverrides['project-main'].defaultRuntimeMode, 'full-access');
  await mcp.saveProject('project-main', 'work', { url: 'https://work.test/mcp', headers: { Authorization: { secret: SECRET } } });
  assert.equal(JSON.stringify((await mcp.list()).projects).includes(SECRET), false);
  assert.deepEqual((await mcp.list()).projects['project-main'].work.headers, { Authorization: { stored: true } });
  // Saving another switch sends the stored secret back redacted, which T3 reads as "keep".
  await mcp.saveProject('project-main', 'docs', { enabled: true });
  assert.deepEqual(t3.calls.at(-1)!.payload.patch.projectSettingsOverrides['project-main'].mcpServers.work.transport.headers[0], { name: 'Authorization', value: '', sensitive: true, valueRedacted: true });
  assert.deepEqual(Object.keys((await mcp.saveProject('project-main', 'docs', null)).servers), ['work']);
  await assert.rejects(mcp.saveProject('project-main', 'missing', { enabled: true }), /no server by that name/);
  await assert.rejects(mcp.saveProject('project-main', 'constructor', { enabled: true }), /no server by that name/);
  await assert.rejects(mcp.saveProject('project-main', 'docs', { headers: { A: 'b' } }), /Give a command or URL/);
  // Two saves at once both land: each reads after the other wrote.
  await Promise.all([mcp.saveProject('project-main', 'one', { command: 'one-mcp' }), mcp.saveProject('project-main', 'two', { command: 'two-mcp' })]);
  assert.deepEqual(Object.keys(t3.settings.projectSettingsOverrides['project-main'].mcpServers).sort(), ['one', 'two', 'work']);
});

test('an older T3 without MCP settings is reported, not broken', async () => {
  const mcp = createMcpServers({ rpc: async (tag) => (tag === 'server.getSettings' ? { providerModelPreferences: {} } : Promise.reject(new Error('unknown'))), mcpTool: async () => { throw new Error('Unknown tool: t3_mcp_servers_read'); } });
  assert.deepEqual(await mcp.list(), { supported: false, servers: {}, projects: {} });
  await assert.rejects(mcp.save('docs', { url: 'https://docs.test' }), { status: 409 });
  assert.equal(await mcp.effective({ projectId: 'p' }), null);
  assert.deepEqual(await mcp.linked('air'), { supported: false, servers: {} });
  // A real failure on the other machine is an error, not "unsupported".
  const failing = createMcpServers({ rpc: async () => ({}), mcpTool: async () => { throw new Error('The project was not found.'); } });
  await assert.rejects(failing.linked('air', 'missing'), { status: 502 });
});

test('a linked machine is read through T3 and nothing but stored passes for a secret', async () => {
  const seen: any[] = [];
  const mcp = createMcpServers({ rpc: async () => ({}), mcpTool: async (tool, args) => { seen.push({ tool, args }); return { servers: { work: { enabled: true, url: 'https://work.test', headers: { Authorization: SECRET, Leaky: { stored: true, value: SECRET }, 'X-Team': 'blue', 'X-Api-Key': '${KEY}' }, oauth: { clientId: 'c', clientSecret: SECRET } }, 'BAD NAME': { command: 'x' } } }; } });
  const read = await mcp.linked('air-m5', 'project-x');
  assert.deepEqual(seen, [{ tool: 't3_mcp_servers_read', args: { environmentId: 'air-m5', projectId: 'project-x' } }]);
  assert.deepEqual(read.servers, { work: { enabled: true, url: 'https://work.test', headers: { Authorization: { stored: true }, Leaky: { stored: true }, 'X-Team': 'blue', 'X-Api-Key': '${KEY}' }, oauth: { clientId: 'c', clientSecret: { stored: true } } } });
  assert.equal(JSON.stringify(read).includes(SECRET), false);
  assert.deepEqual(sanitizeView({ x: { command: 'y', env: { A: { stored: false, value: 'z' } } } }), { x: { enabled: true, command: 'y', args: [], env: { A: { stored: false } } } });
});

test('sign-in passes T3 its own safe message and nothing else', async () => {
  const t3 = fakeT3();
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual(await mcp.signIn('start', { threadId: 't1', providerThreadId: 'p1', server: 'docs' }), { authorizationUrl: 'https://auth.test/approve', signedInAt: null });
  await assert.rejects(mcp.signIn('complete', { threadId: 't1', providerThreadId: 'p1', server: 'docs', callbackUrl: 'http://localhost/cb?code=SECRET-CODE' }), (error: Error) => {
    assert.match(error.message, /session has ended/);
    assert.equal(error.message.includes('SECRET-CODE'), false);
    return true;
  });
  await assert.rejects(mcp.signIn('complete', { threadId: 't1', providerThreadId: 'p1', server: 'docs' }), /Paste the address/);
});

test('a sign-in check asks T3 with an address no agent can take, and any refusal means not yet', async () => {
  const sent: any[] = [];
  let finished = false;
  const mcp = createMcpServers({ rpc: async (tag, payload) => {
    sent.push({ tag, payload });
    if (finished) return { signedInAt: '2026-01-01T00:00:00.000Z' };
    throw new Error(JSON.stringify({ _tag: 'ProviderMcpSignInError', detail: "That isn't an address." }));
  }, mcpTool: async () => ({}) });
  const target = { threadId: 't1', providerThreadId: 'p1', server: 'docs', callbackUrl: 'http://localhost/cb?code=IGNORED' };
  assert.deepEqual(await mcp.signIn('check', target), { signedIn: false, signedInAt: null });
  finished = true;
  assert.deepEqual(await mcp.signIn('check', target), { signedIn: true, signedInAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(sent.map((call) => [call.tag, call.payload.callbackUrl]), [['provider.mcpSignIn.complete', 'http://['], ['provider.mcpSignIn.complete', 'http://[']]);
  assert.throws(() => new URL('http://['), 'the probe must never parse as an address');
});

test('routes answer errors themselves, without echoing a secret T3 repeated', async () => {
  const sent: any[] = [];
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const mcp = createMcpServers({ rpc: async (tag) => { if (tag === 'server.getSettings') return { mcpServers: {} }; throw new Error(`settings write failed near "${SECRET}"`); }, mcpTool: async () => ({}) });
    const routes = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ url: 'https://docs.test', headers: { Authorization: { secret: SECRET } } }), requireJson: () => {} });
    assert.equal(await routes.handle({ method: 'PUT', headers: {} } as any, {} as any, new URL('http://x/api/mcp/servers/docs')), true);
    assert.equal(sent[0].status, 502);
    assert.equal(JSON.stringify(sent).includes(SECRET), false);
    assert.equal(sent[0].body.error, "T3 Code didn't save docs.");
    assert.deepEqual(logged, []);
    // A PUT whose body is null is refused rather than read as a removal.
    const nullRoutes = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => null, requireJson: () => {} });
    await nullRoutes.handle({ method: 'PUT', headers: {} } as any, {} as any, new URL('http://x/api/mcp/servers/docs'));
    assert.equal(sent.at(-1)!.status, 400);
  } finally { console.error = original; }
});

test('views and entries round-trip OAuth clients without their secret', () => {
  const entry = toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { secret: SECRET } } });
  assert.deepEqual(entry.transport, { type: 'http', url: 'https://gmail.test/mcp', headers: [], oauth: { clientId: 'client-1', clientSecret: { value: SECRET, sensitive: true } } });
  assert.deepEqual(viewServer({ transport: { type: 'http', url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { value: '', sensitive: true, valueRedacted: true } } } }),
    { enabled: true, url: 'https://gmail.test/mcp', headers: {}, oauth: { clientId: 'client-1', clientSecret: { stored: true } } });
  assert.throws(() => toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { stored: true } } }), /No secret is stored/);
  // Typed or saved as plain text, a client secret is still only ever stored.
  assert.deepEqual((toT3Entry({ url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: SECRET } }).transport as any).oauth.clientSecret, { value: SECRET, sensitive: true });
  assert.deepEqual(viewServer({ transport: { type: 'http', url: 'https://gmail.test/mcp', oauth: { clientId: 'client-1', clientSecret: { value: SECRET, sensitive: false } } } }).oauth, { clientId: 'client-1', clientSecret: { stored: true } });
});

test('a proposed server is verified without saving, and a disabled one skips the handshake', async () => {
  const t3 = fakeT3({ mcpServers: { docs: { enabled: true, transport: { type: 'http', url: 'https://docs.test/mcp', headers: [{ name: 'Authorization', value: '', sensitive: true, valueRedacted: true }] } } } });
  const mcp = createMcpServers({ rpc: t3.rpc, mcpTool: async () => ({}) });
  assert.deepEqual(await mcp.verify('off', { enabled: false, url: 'https://off.test/mcp' }),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  // A Bot's switch-only entry is valid without a transport and is never started.
  assert.deepEqual(await mcp.verify('docs', { enabled: false }, 'project-main'),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  // An edit that keeps the stored secret validates as a save would, and the secret never reaches the answer.
  assert.deepEqual(await mcp.verify('docs', { enabled: false, url: 'https://docs.test/mcp', headers: { Authorization: { stored: true } } }),
    { supported: true, skipped: true, status: 'skipped', transport: 'none', toolCount: 0 });
  assert.equal(JSON.stringify(t3.settings).includes('Authorization'), true, 'the fixture was not written by a verify');
  await assert.rejects(mcp.verify('docs', { enabled: false, url: 'https://docs.test/mcp', headers: { Other: { stored: true } } }), /No secret is stored for Other/);
  await assert.rejects(mcp.verify('Bad Name', { enabled: false, url: 'https://docs.test/mcp' }), /lowercase/);
  await assert.rejects(mcp.verify('docs', { enabled: false, url: 'ftp://docs.test/mcp' }), /http/);
});

test('the verify route stages the proposed input and answers without an MCP change event', async () => {
  const calls: any[] = [];
  const sent: any[] = [];
  const events: any[] = [];
  const mcp = { verify: async (name: string, input: any, projectId?: string) => { calls.push({ name, input, projectId }); return { supported: true, skipped: false, status: 'ok', transport: 'http', toolCount: 4, protocolVersion: '2025-06-18' }; } } as any;
  const routes = createMcpRoutes({ mcp, events: { emit: (name: string, payload: any) => events.push({ name, payload }) } as any,
    send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ name: 'docs', projectId: 'project-main', input: { url: 'https://docs.test/mcp' } }), requireJson: () => {} });
  assert.equal(await routes.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify')), true);
  assert.deepEqual(calls, [{ name: 'docs', input: { url: 'https://docs.test/mcp' }, projectId: 'project-main' }]);
  assert.deepEqual(sent, [{ status: 200, body: { supported: true, skipped: false, status: 'ok', transport: 'http', toolCount: 4, protocolVersion: '2025-06-18' } }]);
  assert.deepEqual(events, []);
  // Input that isn't an object is refused before it reaches the MCP settings.
  const invalid = createMcpRoutes({ mcp, events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); },
    readBody: async () => ({ name: 'docs', input: null }), requireJson: () => {} });
  await invalid.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify'));
  assert.equal(sent.at(-1)!.status, 400);
  // A refusal keeps its safe, actionable message and status.
  const failing = createMcpRoutes({ mcp: { verify: async () => { throw Object.assign(new Error('Couldn\'t reach the server. Check the URL.'), { status: 422 }); } } as any,
    events: { emit: () => {} } as any, send: (_res, status, body: any) => { sent.push({ status, body }); }, readBody: async () => ({ name: 'docs', input: { url: 'https://docs.test/mcp' } }), requireJson: () => {} });
  await failing.handle({ method: 'POST', headers: {} } as any, {} as any, new URL('http://x/api/mcp/verify'));
  assert.deepEqual(sent.at(-1), { status: 422, body: { error: "Couldn't reach the server. Check the URL." } });
});
