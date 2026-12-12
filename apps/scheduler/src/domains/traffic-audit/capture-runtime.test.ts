import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  observeDnsUdpQuery,
  observeHttpExchange,
  observeUnknownTcpFlow,
  observeWebSocketExchange,
} from "./capture-runtime.js";
import { normalizePathEvidence } from "./contract.js";

function encodeWsServerFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const header = len < 126
    ? Buffer.from([0x80 | (opcode & 0x0f), len])
    : Buffer.from([0x80 | (opcode & 0x0f), 126, (len >> 8) & 0xff, len & 0xff]);
  return Buffer.concat([header, payload]);
}

function attachMinimalWsEcho(server: https.Server): void {
  server.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f;
        const masked = (buf[1]! & 0x80) !== 0;
        const len = buf[1]! & 0x7f;
        const maskLen = masked ? 4 : 0;
        if (buf.length < 2 + maskLen + len) break;
        const payload = Buffer.from(buf.subarray(2 + maskLen, 2 + maskLen + len));
        if (masked) {
          const mask = buf.subarray(2, 6);
          for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
        }
        buf = buf.subarray(2 + maskLen + len);
        if (opcode === 0x1 || opcode === 0x2) {
          socket.write(encodeWsServerFrame(opcode, payload));
          if (req.url === "/ws-abnormal") {
            setTimeout(() => socket.destroy(), 20);
          }
        } else if (opcode === 0x8) {
          socket.write(encodeWsServerFrame(0x8, payload));
          socket.end();
        }
      }
    });
  });
}

function generateSelfSignedCert(): { key: string; cert: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ds-traffic-cert-"));
  try {
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-keyout", keyPath, "-out", certPath,
        "-days", "1", "-subj", "/CN=127.0.0.1",
        "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "ignore" },
    );
    return {
      key: readFileSync(keyPath, "utf8"),
      cert: readFileSync(certPath, "utf8"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function startConnectProxy(): Promise<{ server: http.Server; url: string; tunnels: string[] }> {
  const tunnels: string[] = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(405).end();
  });
  server.on("connect", (req, clientSocket, head) => {
    const target = req.url ?? "";
    tunnels.push(target);
    const [host, rawPort] = target.split(":");
    const port = Number(rawPort || 443);
    const upstream = net.connect(port, host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as net.AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${addr.port}`, tunnels });
    });
  });
}

function buildDnsAnswer(query: Buffer, rcode: number, ipOctets?: [number, number, number, number]): Buffer {
  const id = query.subarray(0, 2);
  let qEnd = 12;
  while (qEnd < query.length && query[qEnd] !== 0) qEnd += 1 + (query[qEnd] ?? 0);
  qEnd += 5;
  const question = query.subarray(12, qEnd);
  const header = Buffer.alloc(12);
  id.copy(header, 0);
  header.writeUInt16BE(0x8180 | (rcode & 0x0f), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(ipOctets ? 1 : 0, 6);
  if (!ipOctets) return Buffer.concat([header, question]);
  const answer = Buffer.from([
    0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x3c, 0x00, 0x04,
    ipOctets[0], ipOctets[1], ipOctets[2], ipOctets[3],
  ]);
  return Buffer.concat([header, question, answer]);
}

test("#1484 isolated local servers: HTTPS direct, upstream CONNECT proxy, SSE interrupt, WS text/binary/abnormal, DNS failure, unknown TCP, TLS verify", async () => {
  const tlsCreds = generateSelfSignedCert();
  const serverLog: Array<{ path: string; remoteIp: string | undefined; body: string }> = [];

  const httpsServer = https.createServer({ key: tlsCreds.key, cert: tlsCreds.cert }, (req, res) => {
    if (req.url === "/sse-interrupt") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Transfer-Encoding": "chunked" });
      res.write("event: tick\ndata: first-event\n\n");
      setTimeout(() => res.socket?.destroy(), 30);
      return;
    }
    if (req.url === "/sse-ok") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("id: 1\ndata: chunk-a\n\n");
      setTimeout(() => {
        res.write("id: 2\ndata: chunk-b\n\n");
        res.end();
      }, 20);
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      serverLog.push({ path: req.url ?? "/", remoteIp: req.socket.remoteAddress, body });
      res.writeHead(200, { "Content-Type": "application/json", "X-Echo": "untouched" });
      res.end(JSON.stringify({ echoed: body, auth: req.headers.authorization ?? null }));
    });
  });
  attachMinimalWsEcho(httpsServer);

  await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
  const httpsPort = (httpsServer.address() as net.AddressInfo).port;
  const proxy = await startConnectProxy();

  // Isolated UDP DNS server (NOERROR for ok.local, NXDOMAIN for missing.local)
  const dnsServer = dgram.createSocket("udp4");
  dnsServer.on("message", (msg, rinfo) => {
    const isMissing = msg.toString("ascii").includes("missing");
    const resp = isMissing ? buildDnsAnswer(msg, 3) : buildDnsAnswer(msg, 0, [127, 0, 0, 1]);
    dnsServer.send(resp, rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => dnsServer.bind(0, "127.0.0.1", resolve));
  const dnsPort = dnsServer.address().port;

  // Isolated unknown-protocol TCP server
  const rawTcpServer = net.createServer((socket) => {
    socket.on("data", (buf: Buffer) => {
      socket.write(Buffer.concat([Buffer.from("RAW-ACK:"), buf]));
      socket.end();
    });
  });
  await new Promise<void>((resolve) => rawTcpServer.listen(0, "127.0.0.1", resolve));
  const rawTcpPort = (rawTcpServer.address() as net.AddressInfo).port;

  try {
    // 1. HTTPS direct (passive non-mutation + server log reconciliation)
    const directBody = '{"probe":"exact-bytes-123"}';
    const direct = await observeHttpExchange({
      url: `https://127.0.0.1:${httpsPort}/direct`,
      method: "POST",
      headers: { Authorization: "Bearer target-auth-xyz", "Content-Type": "application/json" },
      body: directBody,
      ca: tlsCreds.cert,
    });
    assert.equal(direct.statusCode, 200);
    assert.deepEqual(JSON.parse(direct.body.toString("utf8")), {
      echoed: directBody,
      auth: "Bearer target-auth-xyz",
    });
    assert.equal(direct.event.captureStatus, "complete");
    assert.equal(direct.event.pathEvidence.observed_target_ip, "127.0.0.1");
    assert.equal(serverLog[0]?.body, directBody);

    // 2. HTTPS via upstream CONNECT proxy (target IP unverified -> unknown)
    const proxied = await observeHttpExchange({
      url: `https://127.0.0.1:${httpsPort}/via-proxy`,
      method: "POST",
      body: "proxied-payload",
      ca: tlsCreds.cert,
      upstreamProxyUrl: proxy.url,
    });
    assert.equal(proxied.statusCode, 200);
    assert.equal(proxy.tunnels.length, 1);
    const normalizedProxyPath = normalizePathEvidence(proxied.event.pathEvidence);
    assert.equal(normalizedProxyPath.observed_target_ip, "unknown");
    assert.equal(normalizedProxyPath.observed_proxy_entry, new URL(proxy.url).host);

    // 3. SSE streaming (complete) and mid-stream interruption (not marked complete)
    const sseOk = await observeHttpExchange({ url: `https://127.0.0.1:${httpsPort}/sse-ok`, ca: tlsCreds.cert });
    assert.equal(sseOk.event.protocol, "sse");
    assert.equal(sseOk.event.captureStatus, "complete");
    assert.equal(sseOk.event.rawPayload?.sse_events?.length, 2);

    const sseDrop = await observeHttpExchange({ url: `https://127.0.0.1:${httpsPort}/sse-interrupt`, ca: tlsCreds.cert });
    assert.equal(sseDrop.event.protocol, "sse");
    assert.equal(sseDrop.event.captureStatus, "interrupted");

    // 4. WSS text + binary frames (normal close) and abnormal disconnect
    const wsOk = await observeWebSocketExchange({
      url: `wss://127.0.0.1:${httpsPort}/ws-ok`,
      ca: tlsCreds.cert,
      sendMessages: ["hello-ws", Buffer.from([0xde, 0xad, 0xbe, 0xef])],
      closeNormally: true,
    });
    assert.equal(wsOk.event.protocol, "wss");
    assert.equal(wsOk.event.captureStatus, "complete");
    assert.equal(wsOk.received.length, 2);
    assert.equal(wsOk.received[0]?.isBinary, false);
    assert.equal(wsOk.received[1]?.isBinary, true);

    const wsDrop = await observeWebSocketExchange({
      url: `wss://127.0.0.1:${httpsPort}/ws-abnormal`,
      ca: tlsCreds.cert,
      sendMessages: ["trigger-drop"],
      closeNormally: false,
    });
    assert.equal(wsDrop.event.captureStatus, "interrupted");
    assert.equal(wsDrop.event.rawPayload?.ws_close?.abnormal, true);

    // 5. DNS query success + NXDOMAIN failure
    const dnsOk = await observeDnsUdpQuery({ resolverHost: "127.0.0.1", resolverPort: dnsPort, domain: "ok.local" });
    assert.equal(dnsOk.rcode, "NOERROR");
    assert.deepEqual(dnsOk.answers, ["127.0.0.1"]);

    const dnsFail = await observeDnsUdpQuery({ resolverHost: "127.0.0.1", resolverPort: dnsPort, domain: "missing.local" });
    assert.equal(dnsFail.rcode, "NXDOMAIN");
    assert.equal(dnsFail.event.dnsEvidence?.rcode, "NXDOMAIN");

    // 6. Unknown TCP protocol -> metadata retained, plaintext_unavailable
    const rawTcp = await observeUnknownTcpFlow({
      host: "127.0.0.1",
      port: rawTcpPort,
      payload: Buffer.from("BIN-PROTO-42"),
    });
    assert.equal(rawTcp.reply.toString("utf8"), "RAW-ACK:BIN-PROTO-42");
    assert.equal(rawTcp.event.protocol, "unknown");
    assert.equal(rawTcp.event.captureStatus, "plaintext_unavailable");

    // 7. TLS verification failure: never bypasses TLS verify, records plaintext_unavailable gap
    const tlsFail = await observeHttpExchange({
      url: `https://127.0.0.1:${httpsPort}/direct`,
      // Intentionally omit custom self-signed CA so verification fails.
    });
    assert.equal(tlsFail.statusCode, null);
    assert.equal(tlsFail.event.captureStatus, "plaintext_unavailable");
    assert.match(tlsFail.event.visibilityReason ?? "", /tls_verify_failed/);

    // 8. Decryption not authorized: stays metadata-only, never decrypts
    const noDecrypt = await observeHttpExchange({
      url: `https://127.0.0.1:${httpsPort}/direct`,
      ca: tlsCreds.cert,
      allowTlsDecryption: false,
    });
    assert.equal(noDecrypt.event.captureStatus, "plaintext_unavailable");
    assert.equal(noDecrypt.event.visibilityReason, "decryption_not_authorized");
    assert.equal(noDecrypt.event.rawPayload, null);
  } finally {
    httpsServer.close();
    proxy.server.close();
    dnsServer.close();
    rawTcpServer.close();
  }
});
