import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const EGRESS_MEMORY_LIMIT_BYTES = 512 * 1024 * 1024;
const CGROUP_MEMORY_PEAK_CMD =
  'cat /sys/fs/cgroup/memory.peak 2>/dev/null || cat /sys/fs/cgroup/memory/memory.max_usage_in_bytes 2>/dev/null';

export function assertCgroupMemoryPeakWithinLimit(rawPeak, limitBytes = EGRESS_MEMORY_LIMIT_BYTES) {
  const trimmed = String(rawPeak ?? '').trim();
  assert.match(
    trimmed,
    /^[1-9][0-9]*$/,
    `egress container cgroup memory peak must be a positive integer byte count (got ${JSON.stringify(trimmed)})`,
  );
  const cgroupPeakBytes = Number(trimmed);
  assert.ok(
    Number.isSafeInteger(cgroupPeakBytes) && cgroupPeakBytes > 0,
    `egress container cgroup memory peak must be a positive safe integer (got ${JSON.stringify(trimmed)})`,
  );
  assert.ok(
    cgroupPeakBytes < limitBytes,
    `egress container memory peak (${cgroupPeakBytes} bytes) must stay below ${limitBytes} byte cap`,
  );
  return cgroupPeakBytes;
}

export function readCgroupMemoryPeakBytes(readRaw, limitBytes = EGRESS_MEMORY_LIMIT_BYTES) {
  let raw;
  try {
    raw = readRaw();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new assert.AssertionError({
      message: `egress container cgroup memory peak unreadable (memory.peak / memory.max_usage_in_bytes): ${detail}`,
    });
  }
  return assertCgroupMemoryPeakWithinLimit(raw, limitBytes);
}

test('#2126 cgroup memory peak check fails closed on unreadable, zero, invalid, or >= limit values', () => {
  assert.equal(readCgroupMemoryPeakBytes(() => '123456\n'), 123456);
  assert.equal(readCgroupMemoryPeakBytes(() => String(EGRESS_MEMORY_LIMIT_BYTES - 1)), EGRESS_MEMORY_LIMIT_BYTES - 1);

  assert.throws(
    () => readCgroupMemoryPeakBytes(() => { throw new Error('No such file or directory'); }),
    /cgroup memory peak unreadable/,
  );
  for (const bad of ['', '   ', '0', '-1', '12.5', 'NaN', 'Infinity', 'max', '1024 bytes', '99999999999999999999999']) {
    assert.throws(
      () => readCgroupMemoryPeakBytes(() => bad),
      /positive (integer|safe integer)/,
      `expected failure for raw peak ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => readCgroupMemoryPeakBytes(() => String(EGRESS_MEMORY_LIMIT_BYTES)),
    /must stay below/,
  );
  assert.throws(
    () => readCgroupMemoryPeakBytes(() => String(EGRESS_MEMORY_LIMIT_BYTES + 1)),
    /must stay below/,
  );
});

const testDatabaseUrl = process.env.TEST_DATABASE_URL?.trim();
const dockerEnabled = process.env.CI === 'true' || process.env.DEEPSONAR_EGRESS_DOCKER_TEST === '1';

// #1609 P1-5：真实 OpenSandbox mitmdump 透明代理（--cap-add NET_ADMIN + iptables REDIRECT +
// --memory=512m --memory-swap=512m 硬内存上限）端到端验收：
// 1. 真实透明代理捕获 HTTP、实时分段 SSE（连接保持打开时已落库）、实时分段 WebSocket 文本/二进制帧，
//    并验证同一 record ID 在任务/项目/全局/详情/原始载荷五处一致；
// 2. 经真实 mitmdump 流式传输 24 MiB 响应体（超过默认 16m stream_large_bodies 阈值），
//    校验客户端收到完整字节（SHA-256 一致）、容器 OOMKilled=false 且 cgroup 内存峰值 < 512 MiB、
//    证据完整落盘（capture_status=complete，/raw 返回 256 KiB 受控预览，/download?part=response 流式下载完整 24 MiB 且 SHA-256 一致）；
// 3. 经真实透明代理访问 Scheduler Model Gateway（客户端仅持短期 Job Token），
//    验证上游 Mock LLM 收到服务端解密的 Provider 长期密钥，且该密钥在数据库、BlobStore、
//    sidecar 配置与容器日志中零泄露，且 model_gateway 流量不进入目标证据视图。
if (!testDatabaseUrl || !dockerEnabled) {
  test('#1609 P1-5 real mitmdump transparent proxy + 512m memory cap + provider isolation (set TEST_DATABASE_URL and DEEPSONAR_EGRESS_DOCKER_TEST=1 or CI=true)', {
    skip: !testDatabaseUrl ? 'TEST_DATABASE_URL is not set' : 'DEEPSONAR_EGRESS_DOCKER_TEST is not set outside CI',
  }, () => {});
} else {
  test('#1609 P1-5 real mitmdump transparent proxy (--cap-add NET_ADMIN, 512m cap) HTTP/SSE/WS/24MiB streaming + Gateway provider secret isolation', {
    timeout: 240_000,
  }, async (t) => {
    const repoRoot = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const schedulerReq = createRequire(new URL('../../../apps/scheduler/package.json', import.meta.url));
    const { default: postgres } = await import(pathToFileURL(schedulerReq.resolve('postgres')).href);

    const adminUrl = new URL(testDatabaseUrl);
    adminUrl.pathname = '/postgres';
    adminUrl.search = '';
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const dbName = `deepsonar_mitm_p15_${process.pid}_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const targetDbUrl = new URL(testDatabaseUrl);
    targetDbUrl.pathname = `/${dbName}`;
    targetDbUrl.search = '';

    const workDir = await mkdtemp(path.join(tmpdir(), 'p15-mitmdump-'));
    const blobDir = path.join(workDir, 'blobs');
    const sidecarDir = path.join(workDir, 'sidecar');
    await mkdir(blobDir, { recursive: true, mode: 0o755 });
    await mkdir(sidecarDir, { recursive: true, mode: 0o755 });

    const imageTag = `deepsonar-egress-p15:${process.pid}-${Date.now()}`;
    const containerName = `p15-egress-${randomBytes(6).toString('hex')}`;
    let databaseCreated = false;
    let containerStarted = false;
    let endSql = async () => {};
    let closeApp = async () => {};

    // Deterministic 24 MiB streaming payload (384 * 64 KiB) exceeding default 16m stream_large_bodies.
    const largeChunk = Buffer.alloc(64 * 1024, 0x5a);
    const largeChunkCount = 384; // 24 MiB total
    const expectedLargeBytes = largeChunk.length * largeChunkCount;
    const expectedLargeSha256 = (() => {
      const hash = createHash('sha256');
      for (let i = 0; i < largeChunkCount; i += 1) hash.update(largeChunk);
      return hash.digest('hex');
    })();

    // Mid-stream release gate for live SSE connection.
    let releaseSseTail = () => {};
    const sseTailGate = new Promise((resolve) => { releaseSseTail = resolve; });
    const sseChunk0 = `event: seg0\ndata: ${'S'.repeat(70 * 1024)}\n\n`;
    const sseChunk1 = 'event: seg1\ndata: live-sse-tail-ok\n\n';

    // Real RFC 6455 WebSocket upgrade handler on targetServer (minimal, zero extra deps).
    const encodeWsServerFrame = (opcode, payloadBuf) => {
      const len = payloadBuf.length;
      let header;
      if (len < 126) {
        header = Buffer.from([0x80 | opcode, len]);
      } else {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
      }
      return Buffer.concat([header, payloadBuf]);
    };

    const targetServer = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const reqPath = req.url ?? '/';
      if (reqPath === '/p15-mitm-http') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, via: 'real-mitmdump-transparent', path: reqPath }));
        return;
      }
      if (reqPath === '/p15-mitm-sse') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(sseChunk0);
        void sseTailGate.then(() => {
          if (!res.writableEnded) {
            res.write(sseChunk1);
            res.end();
          }
        });
        return;
      }
      if (reqPath === '/p15-mitm-large-24m') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(expectedLargeBytes),
        });
        let sent = 0;
        const pump = () => {
          while (sent < largeChunkCount) {
            sent += 1;
            const ok = res.write(largeChunk);
            if (!ok) {
              res.once('drain', pump);
              return;
            }
          }
          res.end();
        };
        pump();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    targetServer.on('clientError', (_err, socket) => {
      socket.destroy();
    });

    targetServer.on('upgrade', (req, socket) => {
      socket.on('error', () => {});
      if (req.url !== '/p15-mitm-ws') {
        socket.destroy();
        return;
      }
      const key = String(req.headers['sec-websocket-key'] ?? '');
      const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            socket.destroy();
            return;
          }
          const need = offset + (masked ? 4 : 0) + len;
          if (buf.length < need) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const raw = Buffer.from(buf.subarray(offset + (masked ? 4 : 0), need));
          buf = buf.subarray(need);
          if (mask) {
            for (let i = 0; i < raw.length; i += 1) raw[i] ^= mask[i % 4];
          }
          if (opcode === 0x8) {
            socket.write(encodeWsServerFrame(0x8, Buffer.from([0x03, 0xe8])));
            socket.end();
            return;
          }
          if (opcode === 0x1 || opcode === 0x2) {
            // Echo back a binary frame for the first text frame so both text + binary frames are observed.
            if (opcode === 0x1 && raw.toString('utf8') === 'ws-frame-0') {
              socket.write(encodeWsServerFrame(0x2, Buffer.from([0xde, 0xad, 0xbe, 0xef])));
            }
          }
        }
      });
    });

    const upstreamLlmCalls = [];
    const mockUpstreamLlm = http.createServer((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        upstreamLlmCalls.push({
          authorization: String(req.headers.authorization ?? ''),
          path: String(req.url ?? ''),
          body: Buffer.concat(chunks).toString('utf8'),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-p15-mitm',
          object: 'chat.completion',
          model: 'gpt-p15-mitm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'mitm-gateway-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        }));
      });
    });
    mockUpstreamLlm.on('clientError', (_err, socket) => {
      socket.destroy();
    });

    t.after(async () => {
      releaseSseTail();
      if (containerStarted) {
        try { execFileSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' }); } catch {}
      }
      try { execFileSync('docker', ['rmi', '-f', imageTag], { stdio: 'ignore' }); } catch {}
      await closeApp().catch(() => {});
      await endSql().catch(() => {});
      await new Promise((res) => targetServer.close(() => res()));
      await new Promise((res) => mockUpstreamLlm.close(() => res()));
      if (databaseCreated) {
        await admin.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}'`).catch(() => {});
        await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {});
      }
      await admin.end({ timeout: 5 }).catch(() => {});
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    });

    await new Promise((resolve) => targetServer.listen(0, '0.0.0.0', resolve));
    await new Promise((resolve) => mockUpstreamLlm.listen(0, '127.0.0.1', resolve));
    const targetPort = targetServer.address().port;
    const mockLlmPort = mockUpstreamLlm.address().port;

    const hostGwIp = execFileSync(
      'docker',
      ['network', 'inspect', 'bridge', '--format', '{{(index .IPAM.Config 0).Gateway}}'],
      { encoding: 'utf8' },
    ).trim();
    assert.match(hostGwIp, /^\d+\.\d+\.\d+\.\d+$/, `unexpected docker bridge gateway IP: ${hostGwIp}`);

    await admin.unsafe(`CREATE DATABASE "${dbName}"`);
    databaseCreated = true;

    process.env.DATABASE_URL = targetDbUrl.toString();
    process.env.DEEPSONAR_AUTH_REQUIRED = 'true';
    process.env.DEEPSONAR_MASTER_KEY = '00'.repeat(32);
    process.env.AGENT_MODE = 'fake';
    process.env.BLOB_STORE = 'fs';
    process.env.BLOB_DIR = blobDir;

    const [
      { default: Fastify },
      { default: websocket },
      { migrate, sql },
      { registerRoutes },
      { generateToken },
      { encryptSecret },
      { freezeGatewayProviderBinding },
      gatewayMod,
      blobMod,
      trafficMod,
      attemptMod,
    ] = await Promise.all([
      import(pathToFileURL(schedulerReq.resolve('fastify')).href),
      import(pathToFileURL(schedulerReq.resolve('@fastify/websocket')).href),
      import(new URL('../../../apps/scheduler/dist/db.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/routes.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/auth.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/credentials.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/gateway-provider-binding.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/gateway.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/blob-store/index.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/domains/traffic-audit/index.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/domains/job-attempt/index.js', import.meta.url).href),
    ]);

    endSql = () => sql.end({ timeout: 5 });
    await migrate();
    blobMod.setTrafficEvidenceBlobStoreForTests(new blobMod.LocalBlobStore(blobDir));

    const app = Fastify({ logger: false });
    await app.register(websocket);
    registerRoutes(app);
    await app.listen({ host: '0.0.0.0', port: 0 });
    const schedulerPort = app.server.address().port;
    closeApp = async () => {
      blobMod.resetTrafficEvidenceBlobStoreForTests();
      await app.close();
    };

    const projectId = randomUUID();
    const canvasId = randomUUID();
    const credId = randomUUID();
    const jobId = randomUUID();
    const attemptId = randomUUID();
    const providerSecret = 'sk-p15-mitmdump-real-provider-secret-do-not-leak';

    await sql`INSERT INTO projects (id, name) VALUES (${projectId}, 'P15 Real Mitmdump Project')`;
    const enc = encryptSecret(providerSecret);
    await sql`
      INSERT INTO credentials (id, name, kind, provider, project_id, ciphertext, nonce, auth_tag, fingerprint, last4, public_metadata_json)
      VALUES (
        ${credId}, 'p15-mitm-provider', 'llm_provider', 'openai', ${projectId},
        ${enc.ciphertext}, ${enc.nonce}, ${enc.auth_tag},
        'p15-mitm-fp', '8888', ${sql.json({ base_url: `http://127.0.0.1:${mockLlmPort}/v1` })}
      )`;
    const [credRow] = await sql`SELECT * FROM credentials WHERE id = ${credId}`;
    const binding = freezeGatewayProviderBinding(credRow);

    await sql`
      INSERT INTO canvases (id, project_id, title, target_json)
      VALUES (${canvasId}, ${projectId}, 'P15 Mitmdump Task', ${sql.json({ network_policy: { allow_egress: true } })})`;
    await sql`
      INSERT INTO project_traffic_audit_policies (project_id, enabled, allow_tls_decryption, authorized_scope_json)
      VALUES (${projectId}, true, true, ${sql.json({ targets: ['p15-target.test', hostGwIp] })})`;
    await sql`
      INSERT INTO jobs (id, project_id, canvas_id, type, status, agent_snapshot_json, started_at, timeout_sec, lease_expires_at)
      VALUES (
        ${jobId}, ${projectId}, ${canvasId}, 'audit', 'running',
        ${sql.json({
          name: 'audit',
          role_kind: 'role',
          agent_cli: 'pi',
          pi_extensions: [],
          credential_id: credId,
          credential_provider: 'openai',
          upstream_model: 'gpt-p15-mitm',
          settings_config_json: {},
          runtime_knobs: { job_token_max_requests: 0, stall_sec: 600, timeout_sec: 3600, provision_timeout_sec: 600, sources: {} },
          gateway_provider_binding: binding,
          network_policy: { allow_egress: true },
          traffic_audit: { enabled: true, allow_tls_decryption: true },
        })},
        now(), 3600, now() + interval '1 hour'
      )`;
    await sql`
      INSERT INTO job_attempts (id, job_id, attempt_no, status, phase, state_json)
      VALUES (${attemptId}, ${jobId}, 1, 'active', 'agent.ready', ${sql.json(attemptMod.buildAttemptState({ attemptId, jobId, attemptNo: 1, phase: 'agent.ready' }))})`;

    const adminTok = generateToken();
    const projTok = generateToken();
    await sql`
      INSERT INTO api_tokens (name, project_id, token_prefix, token_hash, scopes)
      VALUES
        ('p15-mitm-admin', NULL, ${adminTok.prefix}, ${adminTok.hash}, ${['admin', 'projects:read', 'tasks:read']}),
        ('p15-mitm-proj', ${projectId}, ${projTok.prefix}, ${projTok.hash}, ${['projects:read', 'tasks:read']})`;

    await trafficMod.openTrafficCaptureSession({
      projectId,
      canvasId,
      jobId,
      attemptId,
      agentInstanceId: 'audit:p15-real-mitm',
      agentRole: 'audit',
      captureMode: 'mitmproxy_transparent',
      decryptionAuthorized: true,
    }, sql);

    const [{ issueTrafficAuditIngestToken }, { closeTrafficAuditAttempt }] = await Promise.all([
      import(new URL('../../../apps/scheduler/dist/domains/traffic-audit/ingest-auth.js', import.meta.url).href),
      import(new URL('../../../apps/scheduler/dist/domains/traffic-audit/capture-ingest.js', import.meta.url).href),
    ]);
    const ingestToken = issueTrafficAuditIngestToken({
      projectId,
      canvasId,
      jobId,
      attemptId,
      agentInstanceId: 'audit:p15-real-mitm',
      agentRole: 'audit',
    }).token;
    const jobToken = await gatewayMod.mintJobToken({
      jobId,
      projectId,
      credentialId: credId,
      maxRequests: 0,
      maxTokens: 0,
    });

    await writeFile(
      path.join(sidecarDir, 'ingest.json'),
      JSON.stringify({
        ingest_url: `http://${hostGwIp}:${schedulerPort}/internal/traffic-audit/v1/attempts/${attemptId}`,
        ingest_token: ingestToken,
        job_id: jobId,
        attempt_id: attemptId,
        agent_instance_id: 'audit:p15-real-mitm',
        agent_role: 'audit',
        allow_tls_decryption: true,
        platform_hosts: ['scheduler.internal'],
        gateway_hosts: ['deepsonar-gateway-proxy'],
      }),
      { mode: 0o644 },
    );

    // Build the real customized OpenSandbox egress image from current workspace.
    execFileSync('docker', ['build', '-f', 'deploy/Dockerfile.opensandbox-egress', '-t', imageTag, '.'], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 180_000,
    });

    // Launch real mitmdump --mode transparent with NET_ADMIN + iptables OUTPUT redirect for uid 65534 (nobody)
    // and hard 512 MiB memory + swap ceiling (--memory=512m --memory-swap=512m).
    const startScript = [
      'set -eu',
      `iptables -t nat -A OUTPUT -p tcp -m owner --uid-owner 65534 -d ${hostGwIp} --dport ${targetPort} -j REDIRECT --to-port 18081`,
      `iptables -t nat -A OUTPUT -p tcp -m owner --uid-owner 65534 -d ${hostGwIp} --dport ${schedulerPort} -j REDIRECT --to-port 18081`,
      'exec /usr/local/bin/deepsonar-egress-entrypoint --mode transparent --listen-host 0.0.0.0 --listen-port 18081 --set connection_strategy=lazy',
    ].join('; ');

    execFileSync('docker', [
      'run', '-d',
      '--name', containerName,
      '--cap-add', 'NET_ADMIN',
      '--memory=512m',
      '--memory-swap=512m',
      '--add-host', `p15-target.test:${hostGwIp}`,
      '--add-host', `deepsonar-gateway-proxy:${hostGwIp}`,
      '-v', `${sidecarDir}:/run/deepsonar-traffic-audit:ro`,
      '-e', 'OPENSANDBOX_EGRESS_MITMPROXY_TRANSPARENT=true',
      '-e', 'DEEPSONAR_TRAFFIC_AUDIT_CONFIG_PATH=/run/deepsonar-traffic-audit/ingest.json',
      '-e', 'DEEPSONAR_TRAFFIC_AUDIT_STREAM_SEGMENT_BYTES=65536',
      '-e', 'DEEPSONAR_TRAFFIC_AUDIT_WS_SEGMENT_FRAMES=2',
      '-e', 'DEEPSONAR_TRAFFIC_AUDIT_GATEWAY_HOSTS=deepsonar-gateway-proxy',
      '--entrypoint', '/bin/sh',
      imageTag,
      '-c', startScript,
    ], { stdio: 'pipe', timeout: 30_000 });
    containerStarted = true;

    const execDockerAsync = async (args, { timeout = 30_000, label = args.slice(0, 4).join(' ') } = {}) => {
      try {
        const { stdout } = await execFileAsync('docker', args, {
          encoding: 'utf8',
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        });
        return stdout;
      } catch (err) {
        let logs = '';
        let ndjsonTail = '';
        try {
          logs = execFileSync('docker', ['logs', '--tail', '80', containerName], { encoding: 'utf8' });
        } catch {}
        try {
          ndjsonTail = execFileSync(
            'docker',
            ['exec', containerName, '/bin/sh', '-c', 'tail -n 20 /tmp/deepsonar-traffic-audit/records.ndjson 2>/dev/null || true'],
            { encoding: 'utf8' },
          );
        } catch {}
        const stderr = typeof err?.stderr === 'string' ? err.stderr : '';
        const stdout = typeof err?.stdout === 'string' ? err.stdout : '';
        throw new Error(
          `docker ${label} failed: ${err?.message ?? err}\nstdout=${stdout}\nstderr=${stderr}\n=== container logs ===\n${logs}\n=== records.ndjson ===\n${ndjsonTail}`,
        );
      }
    };

    // Wait for mitmdump transparent listener on :18081 to come up.
    let mitmReady = false;
    for (let i = 0; i < 60 && !mitmReady; i += 1) {
      try {
        execFileSync('docker', [
          'exec', containerName, 'python3', '-c',
          'import socket; s=socket.create_connection(("127.0.0.1", 18081), 1); s.close()',
        ], { stdio: 'ignore', timeout: 5_000 });
        mitmReady = true;
      } catch {
        await delay(250);
      }
    }
    if (!mitmReady) {
      const logs = execFileSync('docker', ['logs', containerName], { encoding: 'utf8' });
      throw new Error(`mitmdump did not start listening on 18081:\n${logs}`);
    }

    const waitForRecords = async (url, predicate, label, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      let lastBody = '';
      while (Date.now() < deadline) {
        const res = await app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${projTok.plaintext}` } });
        lastBody = res.body;
        if (res.statusCode === 200) {
          const parsed = res.json();
          if (predicate(parsed)) return parsed;
        }
        await delay(200);
      }
      const logs = execFileSync('docker', ['logs', '--tail', '60', containerName], { encoding: 'utf8' });
      throw new Error(`timed out waiting for ${label}; last=${lastBody}\n=== container logs ===\n${logs}`);
    };

    // 1) Transparent HTTP request (NO HTTP_PROXY env var; uid 65534 transparently redirected by iptables -> mitmdump).
    // IMPORTANT: use async execFile so targetServer/app in this Node process keep serving requests!
    const httpOut = await execDockerAsync([
      'exec', '--user', '65534:65534', containerName, 'python3', '-c',
      `import urllib.request; print(urllib.request.urlopen("http://p15-target.test:${targetPort}/p15-mitm-http", timeout=15).read().decode())`,
    ], { timeout: 25_000, label: 'transparent-http' });
    assert.ok(httpOut.includes('real-mitmdump-transparent'));

    const taskHttp = await waitForRecords(
      `/canvases/${canvasId}/traffic?q=p15-mitm-http&search_in=url`,
      (d) => d.items.length >= 1,
      'transparent HTTP record',
    );
    const canonicalId = String(taskHttp.items[0].id);
    const [projHttp, globalHttp, detailHttp, rawHttp] = await Promise.all([
      app.inject({ method: 'GET', url: `/projects/${projectId}/traffic?q=p15-mitm-http&search_in=url`, headers: { authorization: `Bearer ${projTok.plaintext}` } }),
      app.inject({ method: 'GET', url: `/traffic-audit?project_ids=${projectId}&q=p15-mitm-http&search_in=url`, headers: { authorization: `Bearer ${adminTok.plaintext}` } }),
      app.inject({ method: 'GET', url: `/traffic-audit/${canonicalId}`, headers: { authorization: `Bearer ${projTok.plaintext}` } }),
      app.inject({ method: 'GET', url: `/traffic-audit/${canonicalId}/raw`, headers: { authorization: `Bearer ${projTok.plaintext}` } }),
    ]);
    assert.equal(projHttp.json().items[0]?.id, canonicalId);
    assert.equal(globalHttp.json().items[0]?.id, canonicalId);
    assert.equal(detailHttp.json().id, canonicalId);
    assert.ok(Buffer.from(rawHttp.json().payload.response.body_base64, 'base64').toString('utf8').includes('real-mitmdump-transparent'));

    // 2) Live SSE streaming through real mitmdump: verify segment 0 persists BEFORE stream ends!
    const sseProc = spawn('docker', [
      'exec', '--user', '65534:65534', containerName, 'python3', '-c',
      `import urllib.request
with urllib.request.urlopen("http://p15-target.test:${targetPort}/p15-mitm-sse", timeout=20) as r:
    data = r.read()
print(len(data))`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let sseStdout = '';
    let sseStderr = '';
    sseProc.stdout.on('data', (c) => { sseStdout += c.toString('utf8'); });
    sseProc.stderr.on('data', (c) => { sseStderr += c.toString('utf8'); });
    const sseExit = new Promise((resolve, reject) => {
      sseProc.on('error', reject);
      sseProc.on('close', resolve);
    });

    const midSse = await waitForRecords(
      `/canvases/${canvasId}/traffic?attempt_id=${attemptId}&protocol=sse&sort_dir=asc`,
      (d) => d.items.some((r) => r.summary?.segment_index === 0 && r.summary?.segment_final === false),
      'live SSE segment 0 mid-connection',
    );
    assert.equal(midSse.items[0].visibility_reason, 'stream_segment');
    releaseSseTail();
    const sseCode = await sseExit;
    assert.equal(sseCode, 0, `SSE client failed (${sseCode}): ${sseStderr}`);
    assert.equal(Number(sseStdout.trim()), Buffer.byteLength(sseChunk0) + Buffer.byteLength(sseChunk1));

    const finalSse = await waitForRecords(
      `/canvases/${canvasId}/traffic?attempt_id=${attemptId}&protocol=sse&sort_dir=asc`,
      (d) => d.items.length >= 2 && d.items.some((r) => r.summary?.segment_final === true),
      'final SSE segment',
    );
    assert.equal(finalSse.items[0].summary.stream_id, finalSse.items[1].summary.stream_id);

    // 3) Live WebSocket (text + binary frames) through real mitmdump with mid-connection segment persistence.
    const wsClientPy = `
import base64, os, socket, struct, time
s = socket.create_connection(("p15-target.test", ${targetPort}), timeout=10)
key = base64.b64encode(os.urandom(16)).decode()
req = (
    "GET /p15-mitm-ws HTTP/1.1\\r\\n"
    "Host: p15-target.test:${targetPort}\\r\\n"
    "Upgrade: websocket\\r\\n"
    "Connection: Upgrade\\r\\n"
    f"Sec-WebSocket-Key: {key}\\r\\n"
    "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
)
s.sendall(req.encode())
hdr = b""
while b"\\r\\n\\r\\n" not in hdr:
    hdr += s.recv(1024)
assert b"101" in hdr, hdr

def send_frame(opcode, data):
    mask = os.urandom(4)
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    s.sendall(bytes([0x80 | opcode, 0x80 | len(data)]) + mask + masked)

send_frame(1, b"ws-frame-0")
# Receive server echoed binary frame (0xdeadbeef) -> 2 frames triggers ws_segment_frames=2!
resp = s.recv(1024)
assert b"\\xde\\xad\\xbe\\xef" in resp, resp
time.sleep(0.5)
send_frame(1, b"ws-frame-2-tail")
send_frame(8, struct.pack("!H", 1000))
s.recv(1024)
s.close()
print("ws-ok")
`;
    const wsOut = await execDockerAsync([
      'exec', '--user', '65534:65534', containerName, 'python3', '-c', wsClientPy,
    ], { timeout: 25_000, label: 'transparent-ws' });
    assert.ok(wsOut.includes('ws-ok'));

    const finalWs = await waitForRecords(
      `/canvases/${canvasId}/traffic?attempt_id=${attemptId}&protocol=ws&sort_dir=asc`,
      (d) => d.items.length >= 2 && d.items.some((r) => r.summary?.segment_final === true),
      'segmented WebSocket records',
    );
    assert.equal(finalWs.items[0].summary.segment_index, 0);
    assert.equal(finalWs.items[0].summary.segment_final, false);
    assert.equal(finalWs.items[finalWs.items.length - 1].summary.segment_final, true);

    // 4) Transparent Model Gateway call (sandbox holds ONLY jobToken, NEVER providerSecret).
    const gwClientPy = `
import json, urllib.request
req = urllib.request.Request(
    "http://deepsonar-gateway-proxy:${schedulerPort}/gateway/v1/chat/completions",
    data=json.dumps({"model": "gpt-p15-mitm", "messages": [{"role": "user", "content": "hi"}]}).encode(),
    headers={
        "Content-Type": "application/json",
        "Authorization": "Bearer ${jobToken.plaintext}",
    },
    method="POST",
)
with urllib.request.urlopen(req, timeout=15) as r:
    print(r.read().decode())
`;
    const gwOut = await execDockerAsync([
      'exec', '--user', '65534:65534', containerName, 'python3', '-c', gwClientPy,
    ], { timeout: 25_000, label: 'transparent-gateway' });
    assert.ok(gwOut.includes('mitm-gateway-ok'));
    assert.equal(upstreamLlmCalls.length, 1);
    assert.equal(upstreamLlmCalls[0].authorization, `Bearer ${providerSecret}`);
    assert.equal(upstreamLlmCalls[0].authorization.includes(jobToken.plaintext), false);

    await waitForRecords(
      `/canvases/${canvasId}/traffic?traffic_class=model_gateway`,
      (d) => d.items.length >= 1,
      'model_gateway classified traffic',
    );

    // 5) 24 MiB large streaming response (> default 16m stream_large_bodies) inside 512 MiB hard cgroup cap.
    const largeClientPy = `
import hashlib, urllib.request
h = hashlib.sha256()
total = 0
with urllib.request.urlopen("http://p15-target.test:${targetPort}/p15-mitm-large-24m", timeout=60) as r:
    while True:
        chunk = r.read(65536)
        if not chunk:
            break
        h.update(chunk)
        total += len(chunk)
print(f"{total} {h.hexdigest()}")
`;
    const largeOut = (await execDockerAsync([
      'exec', '--user', '65534:65534', containerName, 'python3', '-c', largeClientPy,
    ], { timeout: 90_000, label: 'transparent-large-24m' })).trim();
    const [recvBytesStr, recvSha] = largeOut.split(' ');
    assert.equal(Number(recvBytesStr), expectedLargeBytes, 'client must receive all 24 MiB intact through transparent mitmdump');
    assert.equal(recvSha, expectedLargeSha256, '24 MiB stream SHA-256 must match exactly');

    const largeRecs = await waitForRecords(
      `/canvases/${canvasId}/traffic?q=p15-mitm-large-24m&search_in=url`,
      (d) => d.items.some((r) => r.capture_status === 'complete'),
      'complete 24 MiB streaming record',
    );
    const largeRec = largeRecs.items.find((r) => r.capture_status === 'complete');
    assert.ok(largeRec, '24 MiB response must be completely captured via streaming blob upload');
    assert.ok(
      Number(largeRec.blob_bytes) >= expectedLargeBytes,
      `expected blob_bytes >= ${expectedLargeBytes}, got ${largeRec.blob_bytes}`,
    );

    const largeRawRes = await app.inject({
      method: 'GET',
      url: `/traffic-audit/${largeRec.id}/raw`,
      headers: { authorization: `Bearer ${projTok.plaintext}` },
    });
    assert.equal(largeRawRes.statusCode, 200);
    const largeRawResp = largeRawRes.json().payload.response;
    assert.equal(largeRawResp.body_truncated, true, '/raw must cap inline preview for 24 MiB body');
    assert.equal(largeRawResp.body_bytes, expectedLargeBytes);
    assert.equal(largeRawResp.body_blob?.bytes, expectedLargeBytes);
    assert.equal(largeRawResp.body_blob?.sha256, expectedLargeSha256);
    assert.ok(
      Buffer.from(largeRawResp.body_base64 ?? '', 'base64').byteLength <= 256 * 1024,
      '/raw preview body must stay within 256 KiB',
    );

    const largeDownloadRes = await app.inject({
      method: 'GET',
      url: `/traffic-audit/${largeRec.id}/download?part=response`,
      headers: { authorization: `Bearer ${projTok.plaintext}` },
    });
    assert.equal(largeDownloadRes.statusCode, 200);
    assert.equal(largeDownloadRes.rawPayload.byteLength, expectedLargeBytes);
    assert.equal(
      createHash('sha256').update(largeDownloadRes.rawPayload).digest('hex'),
      expectedLargeSha256,
      '/download?part=response must stream the full intact 24 MiB payload',
    );

    // Assert container stayed alive under 512 MiB hard memory cap with OOMKilled=false.
    const stateJson = JSON.parse(execFileSync(
      'docker',
      ['inspect', '--format', '{{json .State}}', containerName],
      { encoding: 'utf8' },
    ));
    assert.equal(stateJson.Running, true, 'egress container must still be running');
    assert.equal(stateJson.OOMKilled, false, 'egress container must NOT be OOMKilled under 512m cap');
    const cgroupPeakBytes = readCgroupMemoryPeakBytes(
      () => execFileSync('docker', [
        'exec', containerName, '/bin/sh', '-c',
        CGROUP_MEMORY_PEAK_CMD,
      ], { encoding: 'utf8' }),
      EGRESS_MEMORY_LIMIT_BYTES,
    );
    assert.ok(cgroupPeakBytes > 0 && cgroupPeakBytes < EGRESS_MEMORY_LIMIT_BYTES);

    await closeTrafficAuditAttempt(jobId, attemptId);

    // Assert target views exclude model_gateway traffic & ZERO providerSecret leakage anywhere.
    const inScopeRes = await app.inject({
      method: 'GET',
      url: `/canvases/${canvasId}/traffic?in_scope_only=true`,
      headers: { authorization: `Bearer ${projTok.plaintext}` },
    });
    assert.equal(inScopeRes.statusCode, 200);
    assert.ok(inScopeRes.json().items.length >= 4);
    assert.ok(inScopeRes.json().items.every((r) => r.traffic_class === 'target'));

    const b64Secret = Buffer.from(providerSecret, 'utf8').toString('base64');
    const dbDump = JSON.stringify({
      records: await sql`SELECT * FROM traffic_evidence_records WHERE project_id = ${projectId}`,
      sessions: await sql`SELECT * FROM traffic_capture_sessions WHERE project_id = ${projectId}`,
      jobs: await sql`SELECT id, agent_snapshot_json FROM jobs WHERE project_id = ${projectId}`,
      audit_logs: await sql`SELECT id, action, resource_type, resource_id, before_json, after_json FROM audit_logs WHERE project_id = ${projectId}`,
    });
    assert.equal(dbDump.includes(providerSecret), false, 'provider secret leaked into PostgreSQL');
    assert.equal(dbDump.includes(b64Secret), false, 'base64 provider secret leaked into PostgreSQL');

    const containerLogs = execFileSync('docker', ['logs', containerName], { encoding: 'utf8' });
    assert.equal(containerLogs.includes(providerSecret), false, 'provider secret leaked into egress container logs');

    const scanDir = async (dir) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await scanDir(full);
        } else {
          const text = await readFile(full, 'utf8');
          assert.equal(text.includes(providerSecret), false, `provider secret leaked into ${full}`);
          assert.equal(text.includes(b64Secret), false, `base64 provider secret leaked into ${full}`);
        }
      }
    };
    await scanDir(blobDir);
    await scanDir(sidecarDir);
  });
}
