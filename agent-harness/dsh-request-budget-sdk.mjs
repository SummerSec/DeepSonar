import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
// CI-only real pinned DSH adapter + SDK, loopback upstream and synthetic token.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { installDshRequestBudget } from './dsh-request-budget-install.mjs';
const root = resolve(process.env.DSH_REQUEST_BUDGET_INSTALL_ROOT ?? 'agent-harness/dsh-runtime');
const require = createRequire(root + '/package.json');
const load = name => import(pathToFileURL(require.resolve(name)).href);
const artifact = await installDshRequestBudget(root, resolve('packages/runtime-sandbox/src'));
const { PiAiAdapter } = await import(pathToFileURL(artifact).href);
const { Context } = await load('@deepseek-ai/cordis');
const { LlmRuntime, createUserMessage } = await load('@deepseek-ai/dsh-llm');
// Public import-only SDK export: resolve from its declared package exports.
const { readFile, writeFile } = await import('node:fs/promises');
const sdkRoot = root + '/node_modules/@earendil-works/pi-ai';
const sdkManifest = JSON.parse(await readFile(sdkRoot + '/package.json', 'utf8'));
const apiEntry = sdkManifest.exports['./api/*'].import.replace('*', 'openai-completions.lazy');
const { openAICompletionsApi } = await import(pathToFileURL(sdkRoot + '/' + apiEntry).href);
const api = openAICompletionsApi();
let remaining = 80;
const requests = [];
let allowanceCount = 0;
let nextFailure;
let noStartRequest;
const retryHeaders = [];
const settlementIds = [];
const server = http.createServer(async (request, response) => {
  assert.equal(request.headers.authorization, 'Bearer synthetic-dsh-token');
  if (request.url === '/gateway/_allowance') {
    allowanceCount++;
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ remaining_tokens: remaining, policy_required: true }));
    return;
  }
  if (request.url.startsWith('/gateway/_settlement/')) {
    const id = request.url.split('/').at(-1);
    settlementIds.push(id);
    const receipt = id === noStartRequest ? { status: 'not_started', reason: 'gateway_transient' } : { status: 'unknown' };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(receipt));
    return;
  }
  assert.equal(request.url, '/gateway/chat/completions');
  retryHeaders.push([request.headers['x-deepsonar-request-id'], request.headers['x-deepsonar-retry-of']]);
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  for (const secret of ['synthetic-dsh-token', 'synthetic-dsh-control', 'synthetic-dsh-om']) {
    assert.ok(!JSON.stringify(body).includes(secret), 'registered prepared/direct SDK context must exclude Job credentials');
  }
  assert.ok(JSON.stringify(body).includes('[REDACTED]'));
  requests.push(body);
  assert.equal(body.model, 'synthetic-model');
  assert.equal(body.stream_options.include_usage, true);
  assert.equal(body.max_tokens ?? body.max_completion_tokens, remaining);
  if (nextFailure) {
    const { status, type } = nextFailure;
    nextFailure = undefined;
    noStartRequest = request.headers['x-deepsonar-request-id'];
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { type, message: type } }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write('data: ' + JSON.stringify({ id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'synthetic reply' }, finish_reason: null }] }) + '\n\n');
  response.write('data: ' + JSON.stringify({ id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 } }) + '\n\n');
  response.end('data: [DONE]\n\n');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const baseUrl = 'http://127.0.0.1:' + server.address().port + '/gateway';
const model = Object.freeze({ provider: 'synthetic', id: 'synthetic-model', name: 'synthetic-model', api: 'openai-completions', baseUrl,
  input: ['text'], reasoning: false, contextWindow: 100000, maxTokens: 256, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
process.env.DEEPSONAR_DSH_FROZEN_IDENTITY = JSON.stringify(model);
const credentialRoot = mkdtempSync(join(tmpdir(), 'dsh-sdk-auth-'));
const credentialDirectory = join(credentialRoot, '.deepsonar-credentials-' + randomUUID());
mkdirSync(credentialDirectory, { mode: 0o700 });
process.env.DEEPSONAR_GATEWAY_TOKEN_FILE = join(credentialDirectory, 'gateway-token');
writeFileSync(process.env.DEEPSONAR_GATEWAY_TOKEN_FILE, 'synthetic-dsh-token', { mode: 0o600 });
process.env.DEEPSONAR_CONTROL_TOKEN_FILE = join(credentialDirectory, 'control-token');
process.env.DEEPSONAR_OM_GATEWAY_TOKEN_FILE = join(credentialDirectory, 'om-token');
writeFileSync(process.env.DEEPSONAR_CONTROL_TOKEN_FILE, 'synthetic-dsh-control', { mode: 0o600 });
writeFileSync(process.env.DEEPSONAR_OM_GATEWAY_TOKEN_FILE, 'synthetic-dsh-om', { mode: 0o600 });
process.env.DEEPSONAR_REQUEST_POLICY_UPSTREAM = baseUrl;
process.env.DEEPSONAR_MODEL_RETRY_MAX_ATTEMPTS = '2';
const provider = { id: model.provider, name: model.provider, baseUrl, getModels: () => [model],
  auth: { apiKey: { name: 'synthetic', resolve: async ({ credential }) => ({ auth: { apiKey: credential.key }, source: 'synthetic' }) } },
  stream: (m, c, o) => api.stream(m, c, o), streamSimple: (m, c, o) => api.streamSimple(m, c, o) };
const profiles = new Map([[model.provider, { provider: model.provider, displayName: model.provider, api: model.api, baseURL: baseUrl,
  streamIdleTimeoutMs: 5000, transport: 'sse', configuredMaxTokens: new Map(), modelErrors: new Map(), piProvider: provider }]]);
const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => 'synthetic-dsh-token',
  auth: { credentials: { read: async () => undefined, list: async () => [] }, authContext: { env: async () => undefined } } });
const ctx = new Context();
try {
  await ctx.plugin(LlmRuntime).await();
  ctx.llm.registerAdapter(['synthetic'], adapter);
  const options = { provider: 'synthetic', model: 'synthetic-model', maxTokens: 128,
    messages: [createUserMessage({ content: [{ type: 'text', text: 'synthetic input ' + [
      process.env.DEEPSONAR_GATEWAY_TOKEN_FILE, process.env.DEEPSONAR_CONTROL_TOKEN_FILE,
      process.env.DEEPSONAR_OM_GATEWAY_TOKEN_FILE,
    ].map(file => readFileSync(file, 'utf8')).join(' ') }], source: 'user' })], tools: [] };
  const consume = async stream => {
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.ok(chunks.some(chunk => JSON.stringify(chunk).includes('synthetic reply')), JSON.stringify(chunks));
    assert.ok(!chunks.some(chunk => chunk.type === 'finish' && ['error', 'aborted'].includes(chunk.reason)), JSON.stringify(chunks));
  };
  // Main prepared call and direct service call used by compaction share registration.
  const prepared = await ctx.llm.prepareCall({ provider: options.provider, model: options.model, maxTokens: options.maxTokens });
  await consume(prepared.stream({ ...options, ...prepared.config }));
  remaining = 32;
  await consume(ctx.llm.stream(options));
  assert.equal(requests.length, 2);
  assert.equal(allowanceCount, 2);
  assert.equal(model.maxTokens, 256);
  // Models.applyAuth runs after initial admission. A provider's auth resolver
  // must not redirect the final model or replace the bound credential.
  const originalAuth = provider.auth.apiKey.resolve;
  provider.auth.apiKey.resolve = async ({ credential }) => ({ auth: { apiKey: credential.key, baseUrl: baseUrl + '/other' }, source: 'synthetic' });
  const redirected = [];
  for await (const chunk of ctx.llm.stream(options)) redirected.push(chunk);
  assert.equal(requests.length, 2);
  assert.ok(redirected.some(chunk => JSON.stringify(chunk).includes('DSH_BUDGET_MODEL_CHANGED')), JSON.stringify(redirected));
  provider.auth.apiKey.resolve = originalAuth;
  remaining = 0;
  const denied = [];
  for await (const chunk of ctx.llm.stream(options)) denied.push(chunk);
  assert.equal(requests.length, 2);
  assert.ok(denied.some(chunk => JSON.stringify(chunk).includes('BUDGET_EXHAUSTED')), JSON.stringify(denied));

  remaining = 32;
  const allowanceBeforeRetry = allowanceCount;
  nextFailure = { status: 502, type: 'upstream_unreachable' };
  await consume(ctx.llm.stream(options));
  assert.equal(requests.length, 4);
  assert.equal(allowanceCount, allowanceBeforeRetry + 2);
  const [[first, firstRetryOf], [second, secondRetryOf]] = retryHeaders.slice(-2);
  assert.match(first, /^[0-9a-f-]{36}$/u);
  assert.match(second, /^[0-9a-f-]{36}$/u);
  assert.notEqual(first, second);
  assert.equal(firstRetryOf, undefined);
  assert.equal(secondRetryOf, first);
  assert.deepEqual(settlementIds, [first]);

  nextFailure = { status: 403, type: 'credential_inactive' };
  const preparedForbidden = await ctx.llm.prepareCall({ provider: options.provider, model: options.model, maxTokens: options.maxTokens });
  const forbidden = [];
  for await (const chunk of preparedForbidden.stream({ ...options, ...preparedForbidden.config })) forbidden.push(chunk);
  assert.equal(requests.length, 5);
  assert.equal(allowanceCount, allowanceBeforeRetry + 3);
  assert.deepEqual(settlementIds, [first]);
  assert.ok(forbidden.some(chunk => JSON.stringify(chunk).includes('credential_inactive')), JSON.stringify(forbidden));
  console.log('DSH 主调用和直接服务通过固定 SDK 的合成网关检查');
} finally {
  rmSync(credentialRoot, { recursive: true, force: true });
  await ctx.fiber.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
const helperPath = root + '/node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/deepsonar-request-budget.mjs';
const originalHelper = await readFile(helperPath);
try {
  await writeFile(helperPath, Buffer.concat([originalHelper, Buffer.from('\n// synthetic integrity mismatch\n')]));
  await assert.rejects(import(pathToFileURL(artifact).href + '?integrity-negative'), /DSH_BUDGET_ARTIFACT_INTEGRITY/);
} finally {
  await writeFile(helperPath, originalHelper);
}
