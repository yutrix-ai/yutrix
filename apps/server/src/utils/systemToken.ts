import crypto from "crypto";
import dotenv from "dotenv";
import { loadDbConfig } from "../db/config";

const envPath = process.cwd().endsWith("server") ? "../../.env" : ".env";
dotenv.config({ path: envPath, quiet: true });

function resolveSystemSeed(): string | null {
  const fromEnv = process.env.PROMPTGATE_SECRET?.trim();
  if (fromEnv) return fromEnv;
  try {
    const fromConfig = loadDbConfig().secret?.trim();
    if (fromConfig) return fromConfig;
  } catch {
    // Ignore config read errors during early bootstrap
  }
  return null;
}

// Derive a stable system token from the configured application secret so it
// works across PM2 cluster workers, or generate a per-process random token when
// no secret is configured (never fall back to a static public string).
const configuredSeed = resolveSystemSeed();
export const systemToken = configuredSeed
  ? crypto
      .createHmac("sha256", configuredSeed)
      .update("promptgate:system-token:v1")
      .digest("hex")
  : crypto.randomBytes(32).toString("hex");
