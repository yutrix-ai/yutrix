import dns from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { normalizeIp } from "./ipAcl";

const METADATA_BLOCKLIST = new BlockList();
METADATA_BLOCKLIST.addAddress("0.0.0.0", "ipv4");
METADATA_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
METADATA_BLOCKLIST.addAddress("::", "ipv6");
METADATA_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");

const PRIVATE_OR_LOOPBACK_BLOCKLIST = new BlockList();
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("127.0.0.0", 8, "ipv4");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addAddress("::1", "ipv6");
PRIVATE_OR_LOOPBACK_BLOCKLIST.addSubnet("fc00::", 7, "ipv6");

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "metadata",
]);

export interface OutboundUrlCheckOptions {
  allowPrivate?: boolean;
  allowedProtocols?: string[];
}

function shouldAllowPrivateTargets(options?: OutboundUrlCheckOptions): boolean {
  if (options?.allowPrivate !== undefined) {
    return options.allowPrivate;
  }
  if (process.env.ALLOW_PRIVATE_UPSTREAM_URLS === "true") {
    return true;
  }
  if (
    process.env.NODE_ENV === "test" &&
    process.env.ENFORCE_SSRF_GUARD_IN_TEST !== "true"
  ) {
    return true;
  }
  return false;
}

export function isForbiddenIpAddress(
  rawIp: string,
  allowPrivate: boolean,
): { forbidden: boolean; reason?: string } {
  const ip = normalizeIp(rawIp);
  const version = isIP(ip);
  if (version === 0) {
    return { forbidden: false };
  }
  const family = version === 6 ? "ipv6" : "ipv4";

  if (METADATA_BLOCKLIST.check(ip, family)) {
    return {
      forbidden: true,
      reason: "禁止访问云元数据或链路本地地址",
    };
  }

  if (!allowPrivate && PRIVATE_OR_LOOPBACK_BLOCKLIST.check(ip, family)) {
    return {
      forbidden: true,
      reason:
        "禁止访问内网或回环地址（如需允许私有上游，请设置环境变量 ALLOW_PRIVATE_UPSTREAM_URLS=true）",
    };
  }

  return { forbidden: false };
}

export async function validateOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlCheckOptions,
): Promise<{ ok: true; url: URL } | { ok: false; error: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "URL 格式无效" };
  }

  const allowedProtocols = options?.allowedProtocols ?? ["http:", "https:"];
  if (!allowedProtocols.includes(parsed.protocol.toLowerCase())) {
    return {
      ok: false,
      error: `不支持的 URL 协议: ${parsed.protocol}`,
    };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    return { ok: false, error: "URL 缺少有效主机名" };
  }

  if (METADATA_HOSTNAMES.has(hostname)) {
    return { ok: false, error: "禁止访问云元数据主机" };
  }

  const allowPrivate = shouldAllowPrivateTargets(options);
  if (
    !allowPrivate &&
    (hostname === "localhost" || hostname.endsWith(".localhost"))
  ) {
    return {
      ok: false,
      error:
        "禁止访问内网或回环地址（如需允许私有上游，请设置环境变量 ALLOW_PRIVATE_UPSTREAM_URLS=true）",
    };
  }

  const directIpCheck = isForbiddenIpAddress(hostname, allowPrivate);
  if (directIpCheck.forbidden) {
    return { ok: false, error: directIpCheck.reason! };
  }

  if (isIP(normalizeIp(hostname)) === 0) {
    try {
      const records = await dns.lookup(hostname, { all: true, verbatim: true });
      for (const rec of records) {
        const resolvedCheck = isForbiddenIpAddress(rec.address, allowPrivate);
        if (resolvedCheck.forbidden) {
          return { ok: false, error: resolvedCheck.reason! };
        }
      }
    } catch {
      // Let downstream network call handle unresolvable hostnames
    }
  }

  return { ok: true, url: parsed };
}

export function hasSameUrlOrigin(
  urlA?: string | null,
  urlB?: string | null,
): boolean {
  const cleanA = (urlA || "").trim();
  const cleanB = (urlB || "").trim();
  if (!cleanA && !cleanB) return true;
  if (!cleanA || !cleanB) return false;
  try {
    const parsedA = new URL(cleanA);
    const parsedB = new URL(cleanB);
    return (
      parsedA.protocol.toLowerCase() === parsedB.protocol.toLowerCase() &&
      parsedA.host.toLowerCase() === parsedB.host.toLowerCase()
    );
  } catch {
    return false;
  }
}
