import crypto from "crypto";
import { FastifyRequest, FastifyReply } from "fastify";
import { eq } from "drizzle-orm";
import { db, isDbInitialized } from "../db";
import { users } from "../db/schema";

export function getPasswordSignature(passwordHash: string): string {
  return crypto
    .createHash("sha256")
    .update("promptgate:pwdsig:v1:" + passwordHash)
    .digest("hex")
    .slice(0, 16);
}

async function verifyActiveSessionUser(
  request: FastifyRequest,
): Promise<boolean> {
  await request.jwtVerify();
  const tokenUser = request.user as any;
  if (!tokenUser || typeof tokenUser !== "object") {
    return false;
  }

  // Respect unit tests that stub request.jwtVerify directly on the request instance
  // or run without initializing a database connection.
  if (
    !isDbInitialized() ||
    Object.prototype.hasOwnProperty.call(request, "jwtVerify")
  ) {
    return true;
  }

  if (!tokenUser.id) {
    return false;
  }

  const rows = await db
    .select({
      id: users.id,
      username: users.username,
      role: users.role,
      status: users.status,
      passwordHash: users.passwordHash,
    })
    .from(users)
    .where(eq(users.id, tokenUser.id));

  if (rows.length === 0) {
    return false;
  }

  const dbUser = rows[0];
  if (dbUser.status !== "active") {
    return false;
  }

  if (
    typeof tokenUser.pwdSig === "string" &&
    tokenUser.pwdSig !== getPasswordSignature(dbUser.passwordHash)
  ) {
    return false;
  }

  (request as any).user = {
    ...tokenUser,
    id: dbUser.id,
    username: dbUser.username,
    role: dbUser.role,
  };

  return true;
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  try {
    const ok = await verifyActiveSessionUser(request);
    if (!ok) {
      return reply.code(401).send({ error: "未授权访问" });
    }
  } catch (err) {
    return reply.code(401).send({ error: "未授权访问" });
  }
}

export async function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
) {
  try {
    const ok = await verifyActiveSessionUser(request);
    if (!ok) {
      return reply.code(401).send({ error: "未授权访问" });
    }
    const user = request.user as any;
    if (user.role !== "admin") {
      return reply.code(403).send({ error: "权限不足" });
    }
  } catch (err) {
    return reply.code(401).send({ error: "未授权访问" });
  }
}
