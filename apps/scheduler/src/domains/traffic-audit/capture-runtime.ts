import { createHash, randomBytes } from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type {
  CaptureStatus,
  IngestTrafficRecordInput,
  RawTrafficPayload,
  TrafficClass,
  TrafficProtocol,
} from "./contract.js";

export interface ObservedTrafficEvent {
  trafficClass: TrafficClass;
  protocol: TrafficProtocol;
  captureStatus: CaptureStatus;
  visibilityReason?: string | null;
  method?: string | null;
  scheme?: string | null;
  targetHost?: string | null;
  targetPort?: number | null;
  pathQuery?: string | null;
  statusCode?: number | null;
  pathEvidence: NonNullable<IngestTrafficRecordInput["pathEvidence"]>;
  dnsEvidence?: IngestTrafficRecordInput["dnsEvidence"];
  summary: Record<string, unknown>;
  rawPayload?: RawTrafficPayload | null;
  observedAt: string;
}

export interface PassiveHttpObserveOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string;
  ca?: string | Buffer;
  upstreamProxyUrl?: string;
  trafficClass?: TrafficClass;
  dnsCandidates?: string[];
  allowTlsDecryption?: boolean;
  timeoutMs?: number;
}

export interface PassiveHttpObserveResult {
  statusCode: number | null;
  headers: Array<[string, string]>;
  body: Buffer;
  streamedChunks: Buffer[];
  error?: string;
  event: ObservedTrafficEvent;
}

function toHeaderPairs(rawHeaders: string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    pairs.push([rawHeaders[i] ?? "", rawHeaders[i + 1] ?? ""]);
  }
  return pairs;
}

function parseSseEvents(text: string): Array<{ event?: string; id?: string; data: string }> {
  const events: Array<{ event?: string; id?: string; data: string }> = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName: string | undefined;
    let id: string | undefined;
    const dataLines: string[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0 || eventName || id) {
      events.push({ ...(eventName ? { event: eventName } : {}), ...(id ? { id } : {}), data: dataLines.join("\n") });
    }
  }
  return events;
}

async function openConnectTunnel(
  proxyUrl: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<{ socket: net.Socket; proxyEntry: string; egressIp: string | null }> {
  const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      timeout: timeoutMs,
    });
    req.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`upstream_proxy_connect_failed:${res.statusCode ?? "unknown"}`));
        return;
      }
      resolve({
        socket,
        proxyEntry: `${proxyUrl.hostname}:${proxyPort}`,
        egressIp: socket.localAddress ?? null,
      });
    });
    req.on("timeout", () => req.destroy(new Error("upstream_proxy_timeout")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Passive HTTP/HTTPS/SSE observer. Never mutates request/response bytes,
 * never disables TLS verification, and preserves streaming delivery.
 */
export async function observeHttpExchange(options: PassiveHttpObserveOptions): Promise<PassiveHttpObserveResult> {
  const parsed = new URL(options.url);
  const isHttps = parsed.protocol === "https:";
  const targetPort = Number(parsed.port || (isHttps ? 443 : 80));
  const method = (options.method ?? "GET").toUpperCase();
  const bodyBuf = options.body === undefined
    ? Buffer.alloc(0)
    : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body, "utf8");
  const reqHeadersObj = { ...(options.headers ?? {}) };
  const reqHeaderPairs: Array<[string, string]> = Object.entries(reqHeadersObj);
  const trafficClass: TrafficClass = options.trafficClass ?? "target";
  const allowDecrypt = options.allowTlsDecryption ?? true;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const observedAt = new Date().toISOString();

  // Unauthorized decryption on HTTPS: never decrypt, emit metadata-only gap record.
  if (isHttps && !allowDecrypt) {
    const event: ObservedTrafficEvent = {
      trafficClass,
      protocol: "https",
      captureStatus: "plaintext_unavailable",
      visibilityReason: "decryption_not_authorized",
      method: null,
      scheme: "https",
      targetHost: parsed.hostname,
      targetPort,
      pathQuery: null,
      statusCode: null,
      pathEvidence: {
        target_host: parsed.hostname,
        target_port: targetPort,
        dns_candidates: options.dnsCandidates ?? [],
        configured_proxy_hops: options.upstreamProxyUrl ? [options.upstreamProxyUrl] : [],
        observed_proxy_entry: options.upstreamProxyUrl ?? null,
        observed_target_ip: null,
        observed_egress_ip: null,
        via_upstream_proxy: Boolean(options.upstreamProxyUrl),
        target_ip_verified: false,
      },
      summary: { tls_decryption_authorized: false },
      rawPayload: null,
      observedAt,
    };
    return { statusCode: null, headers: [], body: Buffer.alloc(0), streamedChunks: [], event };
  }

  let tunnelSocket: net.Socket | undefined;
  let proxyEntry: string | null = null;
  let observedTargetIp: string | null = null;
  let observedEgressIp: string | null = null;
  const viaUpstream = Boolean(options.upstreamProxyUrl);

  try {
    if (options.upstreamProxyUrl) {
      const proxyUrl = new URL(options.upstreamProxyUrl);
      const tunnel = await openConnectTunnel(proxyUrl, parsed.hostname, targetPort, timeoutMs);
      tunnelSocket = tunnel.socket;
      proxyEntry = tunnel.proxyEntry;
      observedEgressIp = tunnel.egressIp;
    }

    const result = await new Promise<{
      statusCode: number;
      headers: Array<[string, string]>;
      body: Buffer;
      streamedChunks: Buffer[];
      interrupted: boolean;
      errorMessage?: string;
    }>((resolve, reject) => {
      const requestOptions: https.RequestOptions = {
        hostname: parsed.hostname,
        port: targetPort,
        method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: reqHeadersObj,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) } : {}),
        ...(tunnelSocket
          ? {
              createConnection: () =>
                isHttps
                  ? tls.connect({
                      socket: tunnelSocket!,
                      ...(net.isIP(parsed.hostname) ? {} : { servername: parsed.hostname }),
                      rejectUnauthorized: true,
                      ...(options.ca ? { ca: options.ca } : {}),
                    })
                  : tunnelSocket!,
            }
          : {}),
      };

      const transport = isHttps ? https : http;
      let settled = false;
      const chunks: Buffer[] = [];
      let statusCode = 0;
      let respHeaders: Array<[string, string]> = [];

      const req = transport.request(requestOptions, (res) => {
        statusCode = res.statusCode ?? 0;
        respHeaders = toHeaderPairs(res.rawHeaders);
        if (!viaUpstream && res.socket) {
          observedTargetIp = res.socket.remoteAddress ?? null;
          observedEgressIp = res.socket.localAddress ?? null;
        }
        res.on("data", (chunk: Buffer) => {
          chunks.push(Buffer.from(chunk));
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const interrupted = !res.complete;
          resolve({
            statusCode,
            headers: respHeaders,
            body: Buffer.concat(chunks),
            streamedChunks: chunks,
            interrupted,
            errorMessage: interrupted ? "stream_interrupted_before_eof" : undefined,
          });
        });
        res.on("aborted", () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers: respHeaders,
            body: Buffer.concat(chunks),
            streamedChunks: chunks,
            interrupted: true,
            errorMessage: "response_stream_aborted",
          });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode,
            headers: respHeaders,
            body: Buffer.concat(chunks),
            streamedChunks: chunks,
            interrupted: true,
            errorMessage: err.message,
          });
        });
      });

      req.on("socket", (socket) => {
        socket.once("connect", () => {
          if (!viaUpstream) {
            observedTargetIp = socket.remoteAddress ?? observedTargetIp;
            observedEgressIp = socket.localAddress ?? observedEgressIp;
          }
        });
      });
      req.on("timeout", () => req.destroy(new Error("request_timeout")));
      req.on("error", (err) => {
        if (settled) return;
        settled = true;
        if (statusCode > 0) {
          resolve({
            statusCode,
            headers: respHeaders,
            body: Buffer.concat(chunks),
            streamedChunks: chunks,
            interrupted: true,
            errorMessage: err.message,
          });
        } else {
          reject(err);
        }
      });
      if (bodyBuf.length > 0) req.write(bodyBuf);
      req.end();
    });

    const contentType = result.headers.find(([k]) => k.toLowerCase() === "content-type")?.[1]?.toLowerCase() ?? "";
    const isSse = contentType.includes("text/event-stream");
    const protocol: TrafficProtocol = isSse ? "sse" : isHttps ? "https" : "http";
    const captureStatus: CaptureStatus = result.interrupted ? "interrupted" : "complete";
    const sseEvents = isSse ? parseSseEvents(result.body.toString("utf8")) : undefined;

    const event: ObservedTrafficEvent = {
      trafficClass,
      protocol,
      captureStatus,
      visibilityReason: result.errorMessage ?? null,
      method,
      scheme: isHttps ? "https" : "http",
      targetHost: parsed.hostname,
      targetPort,
      pathQuery: `${parsed.pathname}${parsed.search}`,
      statusCode: result.statusCode,
      pathEvidence: {
        target_host: parsed.hostname,
        target_port: targetPort,
        dns_candidates: options.dnsCandidates ?? [],
        configured_proxy_hops: options.upstreamProxyUrl ? [options.upstreamProxyUrl] : [],
        observed_proxy_entry: proxyEntry,
        observed_target_ip: viaUpstream ? null : observedTargetIp,
        observed_egress_ip: observedEgressIp,
        via_upstream_proxy: viaUpstream,
        target_ip_verified: !viaUpstream && Boolean(observedTargetIp),
      },
      summary: {
        request_bytes: bodyBuf.byteLength,
        response_bytes: result.body.byteLength,
        stream_chunks: result.streamedChunks.length,
        ...(sseEvents ? { sse_event_count: sseEvents.length } : {}),
      },
      rawPayload: {
        kind: isSse ? "sse" : isHttps ? "https" : "http",
        request: {
          method,
          url: options.url,
          headers: reqHeaderPairs,
          body_base64: bodyBuf.toString("base64"),
        },
        response: {
          status_code: result.statusCode,
          headers: result.headers,
          body_base64: result.body.toString("base64"),
        },
        ...(sseEvents ? { sse_events: sseEvents } : {}),
      },
      observedAt,
    };

    return {
      statusCode: result.statusCode,
      headers: result.headers,
      body: result.body,
      streamedChunks: result.streamedChunks,
      error: result.errorMessage,
      event,
    };
  } catch (error) {
    tunnelSocket?.destroy();
    const message = error instanceof Error ? error.message : String(error);
    const isTlsFailure = /cert|tls|ssl|self-signed|unable to verify|hostname\/ip/i.test(message);
    const event: ObservedTrafficEvent = {
      trafficClass,
      protocol: isHttps ? "https" : "http",
      captureStatus: isTlsFailure ? "plaintext_unavailable" : "interrupted",
      visibilityReason: isTlsFailure ? `tls_verify_failed:${message}` : message,
      method,
      scheme: isHttps ? "https" : "http",
      targetHost: parsed.hostname,
      targetPort,
      pathQuery: `${parsed.pathname}${parsed.search}`,
      statusCode: null,
      pathEvidence: {
        target_host: parsed.hostname,
        target_port: targetPort,
        dns_candidates: options.dnsCandidates ?? [],
        configured_proxy_hops: options.upstreamProxyUrl ? [options.upstreamProxyUrl] : [],
        observed_proxy_entry: proxyEntry,
        observed_target_ip: viaUpstream ? null : observedTargetIp,
        observed_egress_ip: observedEgressIp,
        via_upstream_proxy: viaUpstream,
        target_ip_verified: !viaUpstream && Boolean(observedTargetIp),
      },
      summary: { request_bytes: bodyBuf.byteLength, tls_verification_enforced: isHttps },
      rawPayload: isTlsFailure
        ? null
        : {
            kind: isHttps ? "https" : "http",
            request: { method, url: options.url, headers: reqHeaderPairs, body_base64: bodyBuf.toString("base64") },
            response: null,
          },
      observedAt,
    };
    return { statusCode: null, headers: [], body: Buffer.alloc(0), streamedChunks: [], error: message, event };
  }
}

function buildWsClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, mask, masked]);
}

function parseWsServerFrames(buf: Buffer): {
  frames: Array<{ opcode: number; payload: Buffer }>;
  rest: Buffer;
} {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset]! & 0x0f;
    const second = buf[offset + 1]!;
    const masked = (second & 0x80) !== 0;
    let len = second & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      if (pos + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    let payload = Buffer.from(buf.subarray(pos + maskLen, pos + maskLen + len));
    if (masked) {
      const mask = buf.subarray(pos, pos + 4);
      for (let i = 0; i < payload.length; i += 1) payload[i] = payload[i]! ^ mask[i % 4]!;
    }
    frames.push({ opcode, payload });
    offset = pos + maskLen + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

export async function observeWebSocketExchange(options: {
  url: string;
  ca?: string | Buffer;
  sendMessages: Array<string | Buffer>;
  closeNormally?: boolean;
  timeoutMs?: number;
}): Promise<{
  received: Array<{ isBinary: boolean; data: Buffer }>;
  closeCode: number | null;
  closeReason: string;
  event: ObservedTrafficEvent;
}> {
  const parsed = new URL(options.url);
  const isWss = parsed.protocol === "wss:";
  const targetPort = Number(parsed.port || (isWss ? 443 : 80));
  const observedAt = new Date().toISOString();
  const frames: NonNullable<RawTrafficPayload["ws_frames"]> = [];
  const received: Array<{ isBinary: boolean; data: Buffer }> = [];
  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  return new Promise((resolve) => {
    const transport = isWss ? https : http;
    const req = transport.request({
      hostname: parsed.hostname,
      port: targetPort,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": wsKey,
      },
      timeout: options.timeoutMs ?? 5_000,
      ...(isWss ? { rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) } : {}),
    });

    let closeCode: number | null = null;
    let closeReason = "";
    let finished = false;
    let remoteIp: string | null = null;
    let localIp: string | null = null;

    const finalize = (errorMessage?: string) => {
      if (finished) return;
      finished = true;
      const abnormal = Boolean(errorMessage) || closeCode === null || (closeCode !== 1000 && closeCode !== 1001);
      const event: ObservedTrafficEvent = {
        trafficClass: "target",
        protocol: isWss ? "wss" : "ws",
        captureStatus: abnormal ? "interrupted" : "complete",
        visibilityReason: errorMessage ?? (abnormal ? `ws_abnormal_close:${closeCode ?? "none"}` : null),
        method: "GET",
        scheme: isWss ? "wss" : "ws",
        targetHost: parsed.hostname,
        targetPort,
        pathQuery: `${parsed.pathname}${parsed.search}`,
        statusCode: 101,
        pathEvidence: {
          target_host: parsed.hostname,
          target_port: targetPort,
          observed_target_ip: remoteIp,
          observed_egress_ip: localIp,
          target_ip_verified: Boolean(remoteIp),
        },
        summary: {
          frame_count: frames.length,
          close_code: closeCode,
          close_reason: closeReason,
          abnormal_close: abnormal,
        },
        rawPayload: {
          kind: isWss ? "wss" : "ws",
          ws_frames: frames,
          ws_close: { code: closeCode, reason: closeReason, abnormal },
        },
        observedAt,
      };
      resolve({ received, closeCode, closeReason, event });
    };

    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        finalize("ws_invalid_accept");
        return;
      }
      remoteIp = socket.remoteAddress ?? null;
      localIp = socket.localAddress ?? null;
      let pending = Buffer.from(head);

      const handleBuf = (chunk: Buffer) => {
        pending = Buffer.concat([pending, chunk]);
        const parsedFrames = parseWsServerFrames(pending);
        pending = Buffer.from(parsedFrames.rest);
        for (const frame of parsedFrames.frames) {
          if (frame.opcode === 0x1 || frame.opcode === 0x2) {
            const isBinary = frame.opcode === 0x2;
            received.push({ isBinary, data: frame.payload });
            frames.push({
              from_client: false,
              opcode: isBinary ? "binary" : "text",
              payload_base64: frame.payload.toString("base64"),
            });
          } else if (frame.opcode === 0x8) {
            if (frame.payload.length >= 2) {
              closeCode = frame.payload.readUInt16BE(0);
              closeReason = frame.payload.subarray(2).toString("utf8");
            }
            socket.end();
          }
        }
      };

      socket.on("data", handleBuf);
      socket.on("close", () => finalize());
      socket.on("error", (err) => finalize(err.message));

      if (pending.length > 0) handleBuf(Buffer.alloc(0));

      for (const msg of options.sendMessages) {
        const isBuf = Buffer.isBuffer(msg);
        const buf = isBuf ? msg : Buffer.from(msg, "utf8");
        frames.push({
          from_client: true,
          opcode: isBuf ? "binary" : "text",
          payload_base64: buf.toString("base64"),
        });
        socket.write(buildWsClientFrame(isBuf ? 0x2 : 0x1, buf));
      }

      if (options.closeNormally) {
        setTimeout(() => {
          if (!socket.destroyed) {
            const reasonBuf = Buffer.from("normal_done", "utf8");
            const closePayload = Buffer.alloc(2 + reasonBuf.length);
            closePayload.writeUInt16BE(1000, 0);
            reasonBuf.copy(closePayload, 2);
            closeCode = 1000;
            closeReason = "normal_done";
            socket.write(buildWsClientFrame(0x8, closePayload));
            socket.end();
          }
        }, 40);
      }
    });

    req.on("error", (err) => finalize(err.message));
    req.end();
  });
}

function encodeDnsQuery(id: number, domain: string, qtype = 1): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2); // standard query, RD=1
  header.writeUInt16BE(1, 4); // QDCOUNT=1
  const labels = domain.split(".").filter(Boolean).map((label) => {
    const b = Buffer.from(label, "ascii");
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  const qname = Buffer.concat([...labels, Buffer.from([0])]);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2); // IN
  return Buffer.concat([header, qname, tail]);
}

function parseDnsResponse(buf: Buffer): { rcode: string; answers: string[] } {
  const rcodeNum = buf.length >= 4 ? buf.readUInt16BE(2) & 0x0f : -1;
  const rcodeMap: Record<number, string> = { 0: "NOERROR", 1: "FORMERR", 2: "SERVFAIL", 3: "NXDOMAIN", 5: "REFUSED" };
  const rcode = rcodeMap[rcodeNum] ?? `RCODE_${rcodeNum}`;
  const ancount = buf.length >= 8 ? buf.readUInt16BE(6) : 0;
  let offset = 12;
  while (offset < buf.length && buf[offset] !== 0) {
    offset += 1 + (buf[offset] ?? 0);
  }
  offset += 5; // null label + qtype + qclass
  const answers: string[] = [];
  for (let i = 0; i < ancount && offset + 12 <= buf.length; i += 1) {
    if ((buf[offset]! & 0xc0) === 0xc0) offset += 2;
    else {
      while (offset < buf.length && buf[offset] !== 0) offset += 1 + (buf[offset] ?? 0);
      offset += 1;
    }
    const rtype = buf.readUInt16BE(offset);
    const rdlength = buf.readUInt16BE(offset + 8);
    offset += 10;
    if (rtype === 1 && rdlength === 4 && offset + 4 <= buf.length) {
      answers.push(`${buf[offset]}.${buf[offset + 1]}.${buf[offset + 2]}.${buf[offset + 3]}`);
    }
    offset += rdlength;
  }
  return { rcode, answers };
}

export async function observeDnsUdpQuery(options: {
  resolverHost: string;
  resolverPort: number;
  domain: string;
  queryType?: string;
  timeoutMs?: number;
}): Promise<{ rcode: string; answers: string[]; event: ObservedTrafficEvent }> {
  const observedAt = new Date().toISOString();
  const queryId = Math.floor(Math.random() * 0xffff);
  const packet = encodeDnsQuery(queryId, options.domain, 1);
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.close();
      const dns = {
        query_name: options.domain,
        query_type: options.queryType ?? "A",
        resolver: `${options.resolverHost}:${options.resolverPort}`,
        transport: "udp" as const,
        rcode: "TIMEOUT",
        answers: [],
        encrypted: false,
        error: "dns_query_timeout",
      };
      resolve({
        rcode: "TIMEOUT",
        answers: [],
        event: {
          trafficClass: "dns",
          protocol: "dns_udp",
          captureStatus: "interrupted",
          visibilityReason: "dns_query_timeout",
          targetHost: options.domain,
          targetPort: options.resolverPort,
          pathEvidence: {
            target_host: options.domain,
            target_port: options.resolverPort,
            dns_candidates: [],
            observed_target_ip: options.resolverHost,
            observed_egress_ip: null,
            target_ip_verified: true,
          },
          dnsEvidence: dns,
          summary: { query_name: options.domain, rcode: "TIMEOUT", answer_count: 0 },
          rawPayload: { kind: "dns", dns },
          observedAt,
        },
      });
    }, options.timeoutMs ?? 2_000);

    socket.on("message", (msg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const localIp = socket.address().address;
      socket.close();
      const parsed = parseDnsResponse(msg);
      const dns = {
        query_name: options.domain,
        query_type: options.queryType ?? "A",
        resolver: `${options.resolverHost}:${options.resolverPort}`,
        transport: "udp" as const,
        rcode: parsed.rcode,
        answers: parsed.answers,
        encrypted: false,
        error: parsed.rcode === "NOERROR" ? null : `dns_${parsed.rcode.toLowerCase()}`,
      };
      resolve({
        rcode: parsed.rcode,
        answers: parsed.answers,
        event: {
          trafficClass: "dns",
          protocol: "dns_udp",
          captureStatus: "complete",
          visibilityReason: dns.error,
          targetHost: options.domain,
          targetPort: options.resolverPort,
          pathEvidence: {
            target_host: options.domain,
            target_port: options.resolverPort,
            dns_candidates: parsed.answers,
            observed_target_ip: options.resolverHost,
            observed_egress_ip: localIp,
            target_ip_verified: true,
          },
          dnsEvidence: dns,
          summary: { query_name: options.domain, rcode: parsed.rcode, answer_count: parsed.answers.length },
          rawPayload: { kind: "dns", dns },
          observedAt,
        },
      });
    });

    socket.send(packet, options.resolverPort, options.resolverHost);
  });
}

export async function observeUnknownTcpFlow(options: {
  host: string;
  port: number;
  payload: Buffer;
  timeoutMs?: number;
}): Promise<{ reply: Buffer; event: ObservedTrafficEvent }> {
  const observedAt = new Date().toISOString();
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: options.host, port: options.port });
    sock.setTimeout(options.timeoutMs ?? 3_000);
    const chunks: Buffer[] = [];
    let remoteIp: string | null = null;
    let localIp: string | null = null;

    sock.on("connect", () => {
      remoteIp = sock.remoteAddress ?? null;
      localIp = sock.localAddress ?? null;
      sock.write(options.payload);
      sock.end();
    });
    sock.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    sock.on("end", () => {
      const reply = Buffer.concat(chunks);
      resolve({
        reply,
        event: {
          trafficClass: "other",
          protocol: "unknown",
          captureStatus: "plaintext_unavailable",
          visibilityReason: "unsupported_l7_protocol_metadata_only",
          targetHost: options.host,
          targetPort: options.port,
          pathEvidence: {
            target_host: options.host,
            target_port: options.port,
            observed_target_ip: remoteIp,
            observed_egress_ip: localIp,
            target_ip_verified: Boolean(remoteIp),
          },
          summary: { bytes_sent: options.payload.byteLength, bytes_received: reply.byteLength },
          rawPayload: {
            kind: "transport",
            transport: {
              protocol_hint: "unknown_tcp",
              bytes_sent: options.payload.byteLength,
              bytes_received: reply.byteLength,
              sample_base64: null,
            },
          },
          observedAt,
        },
      });
    });
    sock.on("error", reject);
  });
}
