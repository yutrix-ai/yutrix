import crypto from "crypto";
import { loadDbConfig } from "../db/config";

// Use the application secret as the encryption key
const algorithm = "aes-256-gcm";
let ephemeralFallbackKey: Buffer | null = null;
let warnedEphemeralFallback = false;

const getSecret = (): Buffer => {
  let secret = process.env.PROMPTGATE_SECRET?.trim();
  if (!secret) {
    try {
      secret = loadDbConfig().secret?.trim();
    } catch {
      // Ignore config read failure
    }
  }
  if (!secret) {
    if (!ephemeralFallbackKey) {
      ephemeralFallbackKey = crypto.randomBytes(32);
    }
    if (!warnedEphemeralFallback) {
      warnedEphemeralFallback = true;
      console.warn(
        "[PromptGate] WARNING: PROMPTGATE_SECRET is not set. Using an ephemeral in-memory encryption key; encrypted values will not persist across restarts.",
      );
    }
    return ephemeralFallbackKey;
  }
  return crypto.createHash("sha256").update(secret).digest();
};

export function encryptText(text: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(algorithm, getSecret(), iv);

  let encrypted = cipher.update(text, "utf8", "hex");
  encrypted += cipher.final("hex");
  const authTag = cipher.getAuthTag().toString("hex");

  // Format: iv:authTag:encryptedData
  return `${iv.toString("hex")}:${authTag}:${encrypted}`;
}

export function decryptText(encryptedText: string): string {
  try {
    const parts = encryptedText.split(":");
    if (parts.length !== 3) throw new Error("Invalid encrypted text format");

    const iv = Buffer.from(parts[0], "hex");
    const authTag = Buffer.from(parts[1], "hex");
    const encrypted = parts[2];

    try {
      const decipher = crypto.createDecipheriv(algorithm, getSecret(), iv);
      decipher.setAuthTag(authTag);

      let decrypted = decipher.update(encrypted, "hex", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch (primaryErr) {
      // Non-production read-only compatibility fallback for legacy local dev SQLite DBs
      if (process.env.NODE_ENV !== "production") {
        const legacyDevKey = crypto
          .createHash("sha256")
          .update("dev_secret_key_which_is_32_bytes_!")
          .digest();
        const fallbackDecipher = crypto.createDecipheriv(
          algorithm,
          legacyDevKey,
          iv,
        );
        fallbackDecipher.setAuthTag(authTag);
        let decrypted = fallbackDecipher.update(encrypted, "hex", "utf8");
        decrypted += fallbackDecipher.final("utf8");
        return decrypted;
      }
      throw primaryErr;
    }
  } catch (error) {
    console.error("Failed to decrypt text:", error);
    return "";
  }
}
