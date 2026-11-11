import { FastifyInstance } from "fastify";
import * as userRouteController from "../controllers/userRouteController";
import * as adminRouteController from "../controllers/adminRouteController";
import * as adminRouteMutateController from "../controllers/adminRouteMutateController";
import { requireAuth } from "../middleware/auth";

export default async function (fastify: FastifyInstance) {
  fastify.addHook("onRequest", requireAuth);

  fastify.get("/api/user/routes", userRouteController.getUserRoutes);
  fastify.get("/api/user/providers/:id/models", userRouteController.getProviderModels);
  fastify.post("/api/user/routes/:id/override", userRouteController.overrideUserRoute);

  fastify.get("/api/admin/routes", adminRouteController.getAdminRoutes);
  fastify.get("/api/admin/routes/:id", adminRouteController.getAdminRouteById);
  fastify.post("/api/admin/routes", adminRouteMutateController.createAdminRoute);
  fastify.patch("/api/admin/routes/:id", adminRouteMutateController.updateAdminRoute);
  fastify.delete("/api/admin/routes/:id", adminRouteMutateController.deleteAdminRoute);
}
