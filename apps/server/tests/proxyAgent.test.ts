import { afterEach, describe, expect, it } from "vitest";
import {
  buildProxyAgentOptions,
  clearProxyAgentCacheForTests,
  getCachedProxyAgent,
} from "../src/utils/proxyAgent";

describe("proxyAgent", () => {
  afterEach(() => {
    clearProxyAgentCacheForTests();
  });

  it("disables HTTP/2 and omits proxyTls for http:// proxies", () => {
    const opts = buildProxyAgentOptions("  http://10.8.0.68:11811  ");
    expect(opts).toEqual({
      uri: "http://10.8.0.68:11811",
      allowH2: false,
      requestTls: {
        allowH2: false,
        ALPNProtocols: ["http/1.1"],
      },
    });
    expect("proxyTls" in opts).toBe(false);
  });

  it("disables HTTP/2 on both requestTls and proxyTls for https:// proxies", () => {
    const opts = buildProxyAgentOptions("https://proxy.example.com:8443");
    expect(opts).toEqual({
      uri: "https://proxy.example.com:8443",
      allowH2: false,
      requestTls: {
        allowH2: false,
        ALPNProtocols: ["http/1.1"],
      },
      proxyTls: {
        allowH2: false,
        ALPNProtocols: ["http/1.1"],
      },
    });
  });

  it("omits proxyTls for socks5:// proxies while keeping HTTP/1.1 ALPN on requestTls", () => {
    const opts = buildProxyAgentOptions("socks5://127.0.0.1:1080");
    expect(opts.uri).toBe("socks5://127.0.0.1:1080");
    expect(opts.allowH2).toBe(false);
    expect(opts.requestTls).toEqual({
      allowH2: false,
      ALPNProtocols: ["http/1.1"],
    });
    expect("proxyTls" in opts).toBe(false);
  });

  it("caches ProxyAgent instances by trimmed URL and recreates after close or destroy", async () => {
    const first = await getCachedProxyAgent("http://127.0.0.1:18080");
    const second = await getCachedProxyAgent("  http://127.0.0.1:18080 ");
    expect(second).toBe(first);

    await first.close();
    const afterClose = await getCachedProxyAgent("http://127.0.0.1:18080");
    expect(afterClose).not.toBe(first);

    await afterClose.destroy();
    const afterDestroy = await getCachedProxyAgent("http://127.0.0.1:18080");
    expect(afterDestroy).not.toBe(afterClose);

    await afterDestroy.close();
  });
});
