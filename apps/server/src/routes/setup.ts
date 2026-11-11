import path from "path";
import { FastifyInstance, FastifyPluginAsync } from "fastify";
import { eq } from "drizzle-orm";
import {
  isFreshInstall,
  getSetupPending,
  testDbConnection,
  completeSetup,
  TestDbParams,
  CompleteSetupParams,
} from "../services/setup";
import { loadDbConfig } from "../db/config";
import { resolveDbFilePath } from "../db/path";
import { db } from "../db";
import { users } from "../db/schema";
import { getPasswordSignature } from "../middleware/auth";
import { createRateLimiter } from "../utils/rateLimit";

function validateSetupSqlitePath(sqliteFile?: string): string | null {
  if (!sqliteFile) return null;
  if (sqliteFile.includes("\0")) {
    return "Invalid SQLite file path";
  }
  const normalizedSegments = sqliteFile.replace(/\\/g, "/").split("/");
  if (normalizedSegments.includes("..")) {
    return "Path traversal is not allowed in sqliteFile";
  }
  const projectRoot = process.cwd().endsWith("server")
    ? path.resolve(process.cwd(), "../..")
    : path.resolve(process.cwd());
  const resolved = path.resolve(resolveDbFilePath(sqliteFile, process.cwd()));
  const allowedRoots = [projectRoot, "/app/data"];
  const isInsideAllowedRoot = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + path.sep),
  );
  if (!isInsideAllowedRoot) {
    return "SQLite file path must reside within the application directory";
  }
  return null;
}

const setupTestDbRateLimit = createRateLimiter({
  scope: "setup:test-db",
  max: 15,
  windowMs: 60_000,
});

const setupCompleteRateLimit = createRateLimiter({
  scope: "setup:complete",
  max: 10,
  windowMs: 60_000,
});

const setupRoutes: FastifyPluginAsync = async (fastify: FastifyInstance) => {
  // GET /api/setup/status
  fastify.get("/api/setup/status", async (request, reply) => {
    const fresh = await isFreshInstall();
    const config = loadDbConfig();

    return {
      fresh,
      driver: config.driver,
      setupCompleted: !fresh && !getSetupPending(),
      setupCompletedAt: config.setupCompletedAt || null,
    };
  });

  // POST /api/setup/test-db
  fastify.post<{ Body: TestDbParams }>(
    "/api/setup/test-db",
    { onRequest: [setupTestDbRateLimit] },
    async (request, reply) => {
      const fresh = await isFreshInstall();
      if (!fresh) {
        return reply.code(409).send({
          ok: false,
          error: "Setup has already been completed",
        });
      }

      const { driver, sqliteFile, databaseUrl } = request.body || {};

      if (!driver || (driver !== "sqlite" && driver !== "postgres")) {
        return reply.code(400).send({ ok: false, error: "Invalid or missing driver" });
      }

      if (driver === "sqlite" && sqliteFile) {
        const pathError = validateSetupSqlitePath(sqliteFile);
        if (pathError) {
          return reply.code(400).send({ ok: false, error: pathError });
        }
      }

      const result = await testDbConnection({
        driver,
        sqliteFile,
        databaseUrl,
      });

      if (!result.ok) {
        return reply.code(400).send(result);
      }

      return result;
    },
  );

  // POST /api/setup/complete
  fastify.post<{ Body: CompleteSetupParams }>(
    "/api/setup/complete",
    { onRequest: [setupCompleteRateLimit] },
    async (request, reply) => {
      const fresh = await isFreshInstall();
      if (!fresh) {
        return reply.code(409).send({
          error: "Setup has already been completed",
          message: "System is already configured and initialized.",
        });
      }

      if (request.body?.driver === "sqlite" && request.body?.sqliteFile) {
        const pathError = validateSetupSqlitePath(request.body.sqliteFile);
        if (pathError) {
          return reply.code(400).send({ error: pathError });
        }
      }

      try {
        const result = await completeSetup(request.body);
        const adminRows = await db
          .select({ passwordHash: users.passwordHash })
          .from(users)
          .where(eq(users.id, result.admin.id));
        const pwdSig =
          adminRows.length > 0
            ? getPasswordSignature(adminRows[0].passwordHash)
            : undefined;

        // Issue admin JWT token on completion so user can log in immediately
        const token = fastify.jwt.sign(
          {
            id: result.admin.id,
            username: result.admin.username,
            role: result.admin.role,
            ...(pwdSig ? { pwdSig } : {}),
          },
          { expiresIn: "7d" },
        );

        reply.setCookie("token", token, {
          path: "/",
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "lax",
          maxAge: 7 * 24 * 60 * 60,
        });

        return {
          ok: true,
          message: "Setup completed successfully",
          admin: result.admin,
          token,
        };
      } catch (err: any) {
        const statusCode = err.statusCode || 500;
        return reply.code(statusCode).send({
          error: err.message || "Failed to complete setup",
        });
      }
    },
  );
};

export default setupRoutes;
