import { FastifyInstance } from "fastify";
import { proxyHandler } from "./gatewayHandlers";
import { modelsHandler } from "./models";

const gatewayBodyLimit =
  Number(process.env.MAX_GATEWAY_BODY_BYTES) > 0
    ? Number(process.env.MAX_GATEWAY_BODY_BYTES)
    : 256 * 1024 * 1024; // 256MB default for multimodal/PDF/video LLM payloads

export default async function (fastify: FastifyInstance) {
  const postOpts = { bodyLimit: gatewayBodyLimit };

  // --- Route Registration ---
  fastify.get("/v1/models", modelsHandler);
  fastify.get("/models", modelsHandler);
  fastify.post("/v1/chat/completions", postOpts, proxyHandler);
  fastify.post("/api/paas/v4/chat/completions", postOpts, proxyHandler);
  fastify.post("/v1/responses", postOpts, proxyHandler);
  fastify.post("/v0/responses", postOpts, proxyHandler);
  fastify.post("/responses", postOpts, proxyHandler);
  fastify.post("/v1/messages", postOpts, proxyHandler);
  fastify.post("/v1/complete", postOpts, proxyHandler);
  fastify.post("/v0/chat/completions", postOpts, proxyHandler);
  fastify.post("/v0/messages", postOpts, proxyHandler);
}
