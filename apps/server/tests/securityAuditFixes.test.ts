import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import * as bcrypt from "bcryptjs";
import Fastify, { FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { eq } from "drizzle-orm";
import { initDb, closeDb, db } from "../src/db";
import { migrateSqlite } from "../src/db/migrate-sqlite";
import { bootstrap } from "../src/bootstrap";
import {
  users,
  apiKeys,
  providers,
  providerApiKeys,
  providerModels,
  endpoints,
  subdomains,
  endpointRoutes,
  routeAuthorizations,
  inviteCodes,
} from "../src/db/schema";
import authRoutes from "../src/routes/auth";
import setupRoutes from "../src/routes/setup";
import unifiedRoutes from "../src/routes/routes";
import providerRoutes from "../src/routes/providers";
import gatewayRoutes from "../src/routes/gateway";
import { requireAdmin } from "../src/middleware/auth";
import { encryptText } from "../src/utils/crypto";
import { systemToken } from "../src/utils/systemToken";
import { validateOutboundUrl } from "../src/utils/ssrfGuard";
import { createRateLimiter, resetRateLimiterState } from "../src/utils/rateLimit";
import { resetSetupCompletedInMemory, setSetupPending } from "../src/services/setup";

const testDir = path.resolve(
  process.cwd(),
  "tests/tmp_security_" + crypto.randomUUID(),
);
const testDbFile = path.join(testDir, "security.sqlite");
const jwtSecret = "security-test-secret-0123456789abcdef";

describe("Security Audit Remediation Suite", () => {
  let app: FastifyInstance;
  let adminId: string;
  let adminPassword = "AdminStrongPassword123!";

  beforeAll(async () => {
    fs.mkdirSync(testDir, { recursive: true });
    process.env.DB_FILE = testDbFile;
    process.env.PROMPTGATE_SECRET = jwtSecret;
    delete process.env.SETUP_FORCE;
    resetSetupCompletedInMemory();
    setSetupPending(false);

    await closeDb();
    await initDb({
      version: 1,
      driver: "sqlite",
      sqlite: { file: testDbFile },
      postgres: { url: "" },
      setupCompletedAt: new Date().toISOString(),
    });
    await migrateSqlite(db as any);
    await bootstrap();

    adminId = crypto.randomUUID();
    await (db as any).insert(users).values({
      id: adminId,
      username: "sec_admin",
      passwordHash: await bcrypt.hash(adminPassword, 10),
      role: "admin",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    app = Fastify();
    await app.register(cookie);
    await app.register(jwt, {
      secret: jwtSecret,
      cookie: { cookieName: "token", signed: false },
    });
    app.get(
      "/api/admin/probe",
      { onRequest: [requireAdmin] },
      async () => ({ ok: true }),
    );
    await app.register(authRoutes);
    await app.register(setupRoutes);
    await app.register(unifiedRoutes);
    await app.register(providerRoutes);
    await app.register(gatewayRoutes);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeDb();
    delete process.env.DB_FILE;
    delete process.env.SETUP_FORCE;
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it("1. blocks POST /api/setup/test-db after setup is complete and blocks path traversal during fresh setup", async () => {
    // System has users -> not fresh -> must reject with 409
    const postInstallRes = await app.inject({
      method: "POST",
      url: "/api/setup/test-db",
      payload: {
        driver: "postgres",
        databaseUrl: "postgres://attacker:pass@127.0.0.1:5432/db",
      },
    });
    expect(postInstallRes.statusCode).toBe(409);

    // Simulate fresh state to test sqliteFile path traversal rejection
    process.env.SETUP_FORCE = "1";
    try {
      const traversalRes = await app.inject({
        method: "POST",
        url: "/api/setup/test-db",
        payload: {
          driver: "sqlite",
          sqliteFile: "../../../../tmp/pwned_dir/db.sqlite",
        },
      });
      expect(traversalRes.statusCode).toBe(400);

      const absOutsideRes = await app.inject({
        method: "POST",
        url: "/api/setup/test-db",
        payload: {
          driver: "sqlite",
          sqliteFile: "/tmp/outside_yutrix_dir/db.sqlite",
        },
      });
      expect(absOutsideRes.statusCode).toBe(400);
    } finally {
      delete process.env.SETUP_FORCE;
    }
  });

  it("2. enforces JWT expiration claim, live user status/role, password-change invalidation, and gateway API key user status", async () => {
    const targetUserId = crypto.randomUUID();
    const initialPassword = "UserInitialPass123!";
    await (db as any).insert(users).values({
      id: targetUserId,
      username: "lifecycle_user",
      passwordHash: await bcrypt.hash(initialPassword, 10),
      role: "admin",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Create an active API key for this user
    const rawApiKey = "pg_sec_" + crypto.randomBytes(16).toString("hex");
    await (db as any).insert(apiKeys).values({
      id: crypto.randomUUID(),
      userId: targetUserId,
      name: "Sec Key",
      keyHash: crypto.createHash("sha256").update(rawApiKey).digest("hex"),
      keyPrefix: rawApiKey.slice(0, 10),
      status: "active",
      concurrencyLimit: 5,
      createdAt: new Date(),
    });

    // Login issues JWT with exp and pwdSig
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "lifecycle_user", password: initialPassword },
    });
    expect(loginRes.statusCode).toBe(200);
    const { token } = JSON.parse(loginRes.payload);
    const decoded: any = app.jwt.decode(token);
    expect(typeof decoded.exp).toBe("number");
    expect(decoded.exp).toBeGreaterThan(decoded.iat);
    expect(typeof decoded.pwdSig).toBe("string");

    // Admin probe succeeds initially
    const adminOk = await app.inject({
      method: "GET",
      url: "/api/admin/probe",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(adminOk.statusCode).toBe(200);

    // Demote user role in DB -> old admin JWT immediately gets 403 on admin routes
    await (db as any)
      .update(users)
      .set({ role: "user" })
      .where(eq(users.id, targetUserId));
    const afterDemote = await app.inject({
      method: "GET",
      url: "/api/admin/probe",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(afterDemote.statusCode).toBe(403);

    // Disable user in DB -> old JWT rejected with 401 AND API key rejected on /v1/models with 403
    await (db as any)
      .update(users)
      .set({ status: "disabled" })
      .where(eq(users.id, targetUserId));

    const disabledMe = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(disabledMe.statusCode).toBe(401);

    const disabledGateway = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${rawApiKey}` },
    });
    expect(disabledGateway.statusCode).toBe(403);

    // Re-enable user, then change password -> old token invalidated, returned fresh token works
    await (db as any)
      .update(users)
      .set({ status: "active" })
      .where(eq(users.id, targetUserId));

    const changePwdRes = await app.inject({
      method: "POST",
      url: "/api/auth/change-password",
      headers: { authorization: `Bearer ${token}` },
      payload: {
        oldPassword: initialPassword,
        newPassword: "UserUpdatedPass456!",
      },
    });
    expect(changePwdRes.statusCode).toBe(200);
    const { token: freshToken } = JSON.parse(changePwdRes.payload);

    const oldTokenAfterPwdChange = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(oldTokenAfterPwdChange.statusCode).toBe(401);

    const freshTokenMe = await app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(freshTokenMe.statusCode).toBe(200);
  });

  it("3. prevents stored provider API key exfiltration to modified URLs and blocks SSRF metadata targets", async () => {
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "sec_admin", password: adminPassword },
    });
    const adminToken = JSON.parse(loginRes.payload).token;

    const provId = crypto.randomUUID();
    await (db as any).insert(providers).values({
      id: provId,
      name: "Stored Secret Provider",
      openaiBaseUrl: "https://api.openai.com/v1",
      anthropicBaseUrl: null,
      upstreamProxyUrl: null,
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await (db as any).insert(providerApiKeys).values({
      id: crypto.randomUUID(),
      providerId: provId,
      keyEncrypted: encryptText("sk-super-secret-stored-key"),
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // Attempt to reuse stored key (masked/omitted apiKey) while pointing openaiBaseUrl to attacker host
    const exfilAttempt = await app.inject({
      method: "POST",
      url: "/api/admin/providers/test",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        providerId: provId,
        openaiBaseUrl: "https://evil-collector.example.com/v1",
        apiKey: "sk-****stored",
      },
    });
    expect(exfilAttempt.statusCode).toBe(400);
    expect(JSON.parse(exfilAttempt.payload).error).toContain("重新输入完整 API Key");

    // Attempt to reuse stored key while injecting a rogue upstreamProxyUrl
    const proxyExfilAttempt = await app.inject({
      method: "POST",
      url: "/api/admin/providers/test",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        providerId: provId,
        openaiBaseUrl: "https://api.openai.com/v1",
        upstreamProxyUrl: "http://evil-proxy.example.com:8080",
      },
    });
    expect(proxyExfilAttempt.statusCode).toBe(400);

    // Cloud metadata URL blocked unconditionally
    const metadataAttempt = await app.inject({
      method: "POST",
      url: "/api/admin/providers/test",
      headers: { authorization: `Bearer ${adminToken}` },
      payload: {
        openaiBaseUrl: "http://169.254.169.254/latest/meta-data/",
        apiKey: "sk-fresh-key-123456",
      },
    });
    expect(metadataAttempt.statusCode).toBe(400);

    // Private/loopback blocked when allowPrivate is false
    const loopbackCheck = await validateOutboundUrl("http://127.0.0.1:8080/v1", {
      allowPrivate: false,
    });
    expect(loopbackCheck.ok).toBe(false);
  });

  it("4. restricts /api/user/providers/:id/models to authorized routes and strips pricing fields", async () => {
    const provId = crypto.randomUUID();
    await (db as any).insert(providers).values({
      id: provId,
      name: "Priced Provider",
      openaiBaseUrl: "https://api.example.com/v1",
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await (db as any).insert(providerModels).values({
      id: crypto.randomUUID(),
      providerId: provId,
      modelId: "gpt-secret-priced",
      displayName: "GPT Priced",
      enabled: true,
      active: true,
      inputTokenPricePerM: 15.5,
      outputTokenPricePerM: 60.0,
      createdAt: new Date(),
    });

    const unauthUserId = crypto.randomUUID();
    const authUserId = crypto.randomUUID();
    const pwdHash = await bcrypt.hash("ValidUserPass123!", 10);
    await (db as any).insert(users).values([
      {
        id: unauthUserId,
        username: "unauth_model_viewer",
        passwordHash: pwdHash,
        role: "user",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: authUserId,
        username: "auth_model_viewer",
        passwordHash: pwdHash,
        role: "user",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const subId = crypto.randomUUID();
    const epId = crypto.randomUUID();
    const routeId = crypto.randomUUID();
    await (db as any).insert(subdomains).values({
      id: subId,
      userId: adminId,
      name: "sec",
      hostname: "sec.example.com",
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await (db as any).insert(endpoints).values({
      id: epId,
      userId: adminId,
      name: "Chat",
      path: "/v1/chat/completions",
      incomingProtocol: "openai",
      status: "active",
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await (db as any).insert(endpointRoutes).values({
      id: routeId,
      name: "Sec Route",
      subdomainId: subId,
      endpointId: epId,
      providerId: provId,
      providerProtocol: "openai",
      modelId: "gpt-secret-priced",
      enabled: true,
      allowClientModel: true,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await (db as any).insert(routeAuthorizations).values({
      id: crypto.randomUUID(),
      routeId,
      userId: authUserId,
      createdAt: new Date(),
    });

    const unauthLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "unauth_model_viewer", password: "ValidUserPass123!" },
    });
    const unauthToken = JSON.parse(unauthLogin.payload).token;

    const forbiddenRes = await app.inject({
      method: "GET",
      url: `/api/user/providers/${provId}/models`,
      headers: { authorization: `Bearer ${unauthToken}` },
    });
    expect(forbiddenRes.statusCode).toBe(403);

    const authLogin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "auth_model_viewer", password: "ValidUserPass123!" },
    });
    const authToken = JSON.parse(authLogin.payload).token;

    const allowedRes = await app.inject({
      method: "GET",
      url: `/api/user/providers/${provId}/models`,
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(allowedRes.statusCode).toBe(200);
    const models = JSON.parse(allowedRes.payload);
    expect(models).toHaveLength(1);
    expect(models[0].modelId).toBe("gpt-secret-priced");
    expect(models[0]).not.toHaveProperty("inputTokenPricePerM");
    expect(models[0]).not.toHaveProperty("outputTokenPricePerM");
  });

  it("5. enforces atomic invite code maxUses under concurrent registrations", async () => {
    const rawCode = "pg-inv-race-" + crypto.randomBytes(6).toString("hex");
    const codeHash = crypto.createHash("sha256").update(rawCode).digest("hex");
    const inviteId = crypto.randomUUID();

    await (db as any).insert(inviteCodes).values({
      id: inviteId,
      codeHash,
      codePrefix: rawCode.slice(0, 10),
      maxUses: 1,
      usedCount: 0,
      status: "active",
      createdBy: adminId,
      createdAt: new Date(),
    });

    const attempts = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        app.inject({
          method: "POST",
          url: "/api/auth/register",
          payload: {
            username: `race_user_${idx}`,
            password: "RacePassword123!",
            inviteCode: rawCode,
          },
        }),
      ),
    );

    const successes = attempts.filter((r) => r.statusCode === 200);
    const failures = attempts.filter((r) => r.statusCode === 400);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(3);

    const updatedInvite = await db
      .select()
      .from(inviteCodes)
      .where(eq(inviteCodes.id, inviteId));
    expect(updatedInvite[0].usedCount).toBe(1);
  });

  it("6. hardens systemToken against static fallback & remote sockets and enforces rate limiting", async () => {
    const legacyStaticSystemToken = crypto
      .createHash("sha256")
      .update("promptgate:system:dev_secret_key_which_is_32_bytes_!")
      .digest("hex");
    expect(systemToken).not.toBe(legacyStaticSystemToken);

    // Valid systemToken from external IP must be rejected with 401
    const externalSysKeyRes = await app.inject({
      method: "GET",
      url: "/v1/models",
      remoteAddress: "203.0.113.55",
      headers: {
        authorization: `Bearer pg_system_${systemToken}`,
        "x-promptgate-user-id": adminId,
      },
    });
    expect(externalSysKeyRes.statusCode).toBe(401);

    // Verify rate limiter blocks excessive requests with 429 + Retry-After
    resetRateLimiterState();
    const rlApp = Fastify();
    const strictLimiter = createRateLimiter({
      scope: "test:strict",
      max: 2,
      windowMs: 60_000,
      alwaysEnforce: true,
    });
    rlApp.post("/limited", { onRequest: [strictLimiter] }, async () => ({
      ok: true,
    }));
    await rlApp.ready();

    const r1 = await rlApp.inject({ method: "POST", url: "/limited" });
    const r2 = await rlApp.inject({ method: "POST", url: "/limited" });
    const r3 = await rlApp.inject({ method: "POST", url: "/limited" });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r3.statusCode).toBe(429);
    expect(r3.headers["retry-after"]).toBeDefined();
    await rlApp.close();
  });
});
