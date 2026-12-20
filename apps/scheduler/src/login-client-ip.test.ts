import assert from "node:assert/strict";
import Fastify from "fastify";
import test from "node:test";

import { buildTrustProxyOption, config } from "./config.js";

test("Scheduler trustProxy hop 1 uses the Web-forwarded client, not the Web socket", async () => {
  assert.equal(config.http.trustProxyHops, 1);
  const app = Fastify({
    logger: false,
    trustProxy: buildTrustProxyOption(config.http.trustProxyHops),
  });
  app.post("/echo-ip", async (req) => ({ ip: req.ip }));
  await app.ready();
  try {
    // Official Web overwrites XFF with the inbound TCP peer, then Scheduler
    // trusts exactly one hop (the Web container at remoteAddress).
    const proxied = await app.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "203.0.113.9" },
      remoteAddress: "10.0.0.8",
    });
    assert.equal(proxied.statusCode, 200);
    assert.equal(JSON.parse(proxied.body).ip, "203.0.113.9");

    const untrustedExtraHop = await app.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "8.8.8.8, 9.9.9.9" },
      remoteAddress: "10.0.0.8",
    });
    assert.equal(
      JSON.parse(untrustedExtraHop.body).ip,
      "9.9.9.9",
      "only the last hop before Scheduler is trusted; extra proxies collapse the IP bucket",
    );

    const directPublicSpoof = await app.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "203.0.113.99" },
      remoteAddress: "198.51.100.7",
    });
    assert.equal(
      JSON.parse(directPublicSpoof.body).ip,
      "198.51.100.7",
      "direct public peers cannot spoof X-Forwarded-For under Fastify 5.12+ peer-checked trustProxy",
    );

    const ipv4MappedProxy = await app.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "203.0.113.42" },
      remoteAddress: "::ffff:172.18.0.5",
    });
    assert.equal(
      JSON.parse(ipv4MappedProxy.body).ip,
      "203.0.113.42",
      "IPv4-mapped IPv6 Docker bridge reverse proxy peer is trusted for hop 1",
    );
  } finally {
    await app.close();
  }
});

test("Scheduler buildTrustProxyOption handles multi-hop trusted local proxies, disabled mode, and mixed public hops", async () => {
  assert.equal(buildTrustProxyOption(0), false);
  assert.equal(buildTrustProxyOption(-1), false);

  const twoHopsApp = Fastify({
    logger: false,
    trustProxy: buildTrustProxyOption(2),
  });
  twoHopsApp.post("/echo-ip", async (req) => ({ ip: req.ip }));
  await twoHopsApp.ready();
  try {
    // 2 trusted local/private proxies (ingress 10.0.0.2 -> web 172.18.0.3 -> scheduler): extracts real client IP.
    const twoTrustedHops = await twoHopsApp.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "198.51.100.25, 10.0.0.2" },
      remoteAddress: "172.18.0.3",
    });
    assert.equal(JSON.parse(twoTrustedHops.body).ip, "198.51.100.25");

    // 3rd spoofed entry before the 2 trusted hops is ignored.
    const cappedAtTwoHops = await twoHopsApp.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "1.1.1.1, 198.51.100.25, 10.0.0.2" },
      remoteAddress: "172.18.0.3",
    });
    assert.equal(JSON.parse(cappedAtTwoHops.body).ip, "198.51.100.25");

    // If the 2nd hop is a public IP rather than a private/local proxy, traversal stops at that public IP.
    const publicMiddleHop = await twoHopsApp.inject({
      method: "POST",
      url: "/echo-ip",
      headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.88" },
      remoteAddress: "172.18.0.3",
    });
    assert.equal(JSON.parse(publicMiddleHop.body).ip, "203.0.113.88");
  } finally {
    await twoHopsApp.close();
  }
});
