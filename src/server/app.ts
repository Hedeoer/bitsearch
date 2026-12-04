import fs from "node:fs";
import path from "node:path";
import express from "express";
import helmet from "helmet";
import type { AppContext } from "./app-context.js";
import { createAuthRouter } from "./http/auth-routes.js";
import { createAdminRouter } from "./http/admin-routes.js";
import {
  requireAdminAuth,
  requireAdminWriteOrigin,
  requireMcpAuth,
} from "./http/middleware.js";
import { AppHttpError } from "./lib/http.js";
import {
  handleMcpDelete,
  handleMcpGet,
  handleMcpPost,
  initializeModernMcpContext,
} from "./mcp/transport-router.js";
import { requireAllowedOrigin } from "./http/middleware.js";

function resolvePublicDirectory(): string {
  return path.resolve(process.cwd(), "dist/public");
}

function buildCspDirectives() {
  return {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    connectSrc: ["'self'"],
    fontSrc: ["'self'", "data:"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
    imgSrc: ["'self'", "data:"],
    objectSrc: ["'none'"],
    scriptSrc: ["'self'"],
    styleSrc: ["'self'", "'unsafe-inline'"],
  };
}

export function createApp(context: AppContext) {
  const app = express();
  const publicDir = resolvePublicDirectory();
  initializeModernMcpContext(context);

  if (context.bootstrap.trustProxy) {
    app.set("trust proxy", 1);
  }
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: buildCspDirectives(),
      },
      crossOriginOpenerPolicy: false,
      strictTransportSecurity: false,
    }),
  );
  app.use((req, res, next) => {
    if (req.secure) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    }
    next();
  });
  app.use(express.json({ limit: "2mb" }));

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/api/admin", createAuthRouter(context));
  app.use(
    "/api/admin",
    requireAdminAuth(context),
    requireAdminWriteOrigin(context),
    createAdminRouter(context),
  );

  app.post("/mcp", requireMcpAuth(context), (req, res, next) => {
    handleMcpPost(context, req, res).catch(next);
  });
  app.get("/mcp", requireAllowedOrigin(context), (req, res, next) => {
    if (req.header("mcp-protocol-version") !== "2026-07-28") {
      requireMcpAuth(context)(req, res, next);
      return;
    }
    handleMcpGet(req, res).catch(next);
  });
  app.delete("/mcp", requireAllowedOrigin(context), (req, res, next) => {
    if (req.header("mcp-protocol-version") !== "2026-07-28") {
      requireMcpAuth(context)(req, res, next);
      return;
    }
    handleMcpDelete(req, res).catch(next);
  });

  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.use((_req, res) => {
      res.sendFile(path.join(publicDir, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.type("text/plain").send("Frontend bundle not built yet. Run `npm run build`.");
    });
  }

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof AppHttpError) {
      res.status(error.statusCode).json({ error: error.code });
      return;
    }
    if (
      error
      && typeof error === "object"
      && "type" in error
      && (error as { type?: string }).type === "entity.too.large"
    ) {
      res.status(413).json({ error: "payload_too_large" });
      return;
    }
    console.error(error);
    res.status(500).json({ error: "internal_server_error" });
  });

  return app;
}
