import { claudeCliFingerprintHeaders } from "./claude-cli-fingerprint.js";

export interface GatewayUpstreamHeaderOptions {
  upstreamPath?: string;
  gatewayVendor?: string | null;
}

function isAnthropicUpstreamPath(upstreamPath?: string): boolean {
  if (!upstreamPath) return false;
  const normalized = upstreamPath.trim().toLowerCase();
  return normalized.startsWith("/v1/messages") || normalized.startsWith("/messages");
}

/**
 * #918 / #1554: protocol defaults the Gateway trusts for a provider. Kept separate from
 * final auth carriers so a CLI's own protocol headers can override defaults while nothing
 * can override authentication. For multi-protocol `gateway` credentials, headers follow
 * the concrete upstream path (`/v1/messages` vs OpenAI routes) and tag Magpie with DeepSonar UA.
 */
export function upstreamProtocolHeaders(
  provider: string,
  options?: GatewayUpstreamHeaderOptions,
): Record<string, string> {
  if (provider === "gateway") {
    const isMagpie = options?.gatewayVendor === "magpie";
    if (isAnthropicUpstreamPath(options?.upstreamPath)) {
      return isMagpie
        ? { "anthropic-version": "2023-06-01", "user-agent": "DeepSonar" }
        : { "anthropic-version": "2023-06-01", ...claudeCliFingerprintHeaders() };
    }
    return isMagpie ? { "user-agent": "DeepSonar" } : {};
  }
  if (provider !== "anthropic") return {};
  // #736: third-party Anthropic-compatible relays also fingerprint the Claude CLI.
  return { "anthropic-version": "2023-06-01", ...claudeCliFingerprintHeaders() };
}

/** Final authentication, always generated from the currently bound credential. */
export function upstreamFinalAuthHeaders(
  provider: string,
  secret: string,
  options?: Pick<GatewayUpstreamHeaderOptions, "upstreamPath">,
): Record<string, string> {
  switch (provider) {
    case "gateway":
      return isAnthropicUpstreamPath(options?.upstreamPath)
        ? { authorization: `Bearer ${secret}`, "x-api-key": secret }
        : { authorization: `Bearer ${secret}` };
    case "anthropic":
      // 官方 Anthropic 认 x-api-key；第三方兼容代理（及本机 Claude Code）认 Bearer。
      return { authorization: `Bearer ${secret}`, "x-api-key": secret };
    case "openai":
      return { authorization: `Bearer ${secret}` };
    default:
      return {};
  }
}

/** 按 provider 注入真实认证头（与 credential-test.ts 行为一致） */
export function upstreamAuthHeaders(
  provider: string,
  secret: string,
  options?: GatewayUpstreamHeaderOptions,
): Record<string, string> {
  return { ...upstreamProtocolHeaders(provider, options), ...upstreamFinalAuthHeaders(provider, secret, options) };
}
