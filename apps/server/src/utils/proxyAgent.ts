import type { ProxyAgent } from "undici";

export type ProxyAgentOptions = {
  uri: string;
  allowH2: false;
  requestTls: {
    allowH2: false;
    ALPNProtocols: ["http/1.1"];
  };
  proxyTls?: {
    allowH2: false;
    ALPNProtocols: ["http/1.1"];
  };
};

/**
 * Build undici ProxyAgent options with HTTP/2 disabled.
 *
 * undici 8 enables `allowH2` by default. On Node 24, aborting an active HTTP/2
 * request/upload (such as a TTFB timeout or client disconnect) can spin inside
 * `node::http2::Http2Session::SendPendingData` -> `nghttp2_session_mem_send`,
 * blocking the event loop and growing native mmap RSS by hundreds of MB/s until
 * PM2 kills the process.
 *
 * `proxyTls` is only attached for `https://` proxies because undici's
 * `Socks5ProxyAgent` treats any truthy `proxyTls` as an HTTPS proxy endpoint.
 */
export function buildProxyAgentOptions(proxyUrl: string): ProxyAgentOptions {
  const trimmed = proxyUrl.trim();
  const isHttpsProxy = /^https:/i.test(trimmed);
  return {
    uri: trimmed,
    allowH2: false,
    requestTls: {
      allowH2: false,
      ALPNProtocols: ["http/1.1"],
    },
    ...(isHttpsProxy
      ? {
          proxyTls: {
            allowH2: false,
            ALPNProtocols: ["http/1.1"],
          },
        }
      : {}),
  };
}

type CachedProxyAgent = ProxyAgent & { readonly destroyed?: boolean; readonly closed?: boolean };

const proxyAgentCache = new Map<string, CachedProxyAgent>();

export async function getCachedProxyAgent(proxyUrl: string): Promise<ProxyAgent> {
  const key = proxyUrl.trim();
  let agent = proxyAgentCache.get(key);
  if (!agent || agent.destroyed || agent.closed) {
    const { ProxyAgent: PA } = await import("undici");
    agent = new PA(buildProxyAgentOptions(key)) as CachedProxyAgent;
    proxyAgentCache.set(key, agent);
  }
  return agent;
}

export function clearProxyAgentCacheForTests(): void {
  proxyAgentCache.clear();
}
