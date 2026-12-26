import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import path from "node:path";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { appRouter } from "../routers";
import { backgroundBaseUrl, configuredPublicUrl } from "../public-url";
import { MailcraftScheduler } from "../scheduler";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { registerCampaignPublicRoutes } from "../scheduled";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.set("trust proxy", 1);
  registerCampaignPublicRoutes(app);
  // User-uploaded media library images, stored on the local disk.
  app.use("/uploads", express.static(path.resolve(process.cwd(), "uploads")));
  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  // Internal cron loop: sends scheduled campaigns and active automations.
  const publicUrl = backgroundBaseUrl(port);
  if (publicUrl) {
    if (!configuredPublicUrl())
      console.warn(
        `[Scheduler] PUBLIC_URL is not set: links in scheduled emails will point to ${publicUrl}.`
      );
    new MailcraftScheduler().start(publicUrl);
  } else {
    console.error(
      "[Scheduler] NOT started: set PUBLIC_URL (e.g. https://mail.example.com). Without it, unsubscribe and tracking links would be broken."
    );
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
  });
}

startServer().catch(console.error);
