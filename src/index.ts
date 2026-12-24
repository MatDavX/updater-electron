import { Elysia } from "elysia";
import { GitHubCache } from "./github";
import { Storage } from "./storage";
import { updateRoutes } from "./routes/update";
import { downloadRoutes } from "./routes/download";
import { dashboardRoutes } from "./routes/dashboard";
import { apiRoutes } from "./routes/api";
import { eventRoutes } from "./routes/events";
import { minVersionRoutes } from "./routes/min-version";
import { fleetPublicRoutes } from "./routes/fleet-public";
import { fleetAdminRoutes } from "./routes/fleet-admin";
import { companyAdminRoutes } from "./routes/company-admin";
import { statusRoutes } from "./routes/status";
import { versionRoutes } from "./routes/version";
import { rateLimiter } from "./middleware/rate-limit";
import { authGuard, requestAuthGate } from "./middleware/auth";
import { sseBroker } from "./sse";
import { stateStore } from "./state-store";
import { pruneFleet, FLEET_RETENTION_DAYS } from "./fleet";

const github = new GitHubCache();
const storage = new Storage();

await stateStore.load();
console.log(`[state] carregado: minVersion=${stateStore.get().minVersion ?? "-"} activeVersion=${stateStore.get().activeVersion ?? "-"} fleet=${Object.keys(stateStore.get().fleet).length} forcedCompanies=${Object.keys(stateStore.get().forcedCompanies).length}`);

const prunedCount = pruneFleet(stateStore);
if (prunedCount > 0) {
  console.log(`[fleet] ${prunedCount} terminal(is) removido(s) do inventário (lastSeen > ${FLEET_RETENTION_DAYS} dias)`);
}

await github.refresh().catch((err) => {
  console.error("Warning: Initial GitHub fetch failed:", err.message);
});

const port = Number(Bun.env.PORT) || 3000;

const refreshRoutes = new Elysia()
  .use(authGuard())
  .post("/refresh", async ({ set }) => {
    try {
      storage.clearCache();
      await github.refresh();
      // O build chama /refresh depois de publicar: sem isto o histórico
      // (allReleasesCache, TTL próprio) só enxerga a versão nova até 15 min depois.
      github.invalidateAllReleases();
      const release = await github.getLatest();
      sseBroker.broadcast("refresh", { version: release?.version });
      return { status: "refreshed", version: release?.version };
    } catch (err: unknown) {
      set.status = 500;
      const message = err instanceof Error ? err.message : "Unknown error";
      return { status: "error", message };
    }
  });

const app = new Elysia()
  // Roda ANTES do roteamento/parse de body — evita que `POST /api/upload`
  // (multipart) grave o arquivo em disco antes da checagem de auth rodar
  // (ver `requestAuthGate` em `src/middleware/auth.ts`, finding #4). Os
  // usos de `authGuard()` scoped continuam como fallback.
  .onRequest(requestAuthGate(Bun.env.API_SECRET, Bun.env.WEB_API_SECRET))
  .use(rateLimiter())
  .use(dashboardRoutes(github, storage))
  .use(eventRoutes(stateStore))
  .use(minVersionRoutes(stateStore))
  .use(fleetPublicRoutes(stateStore, sseBroker))
  .use(fleetAdminRoutes(stateStore, sseBroker))
  .use(companyAdminRoutes(stateStore, sseBroker))
  .use(statusRoutes(github, stateStore, sseBroker))
  .use(versionRoutes(github, storage))
  .use(updateRoutes(github, storage))
  .use(downloadRoutes(github, storage))
  .use(apiRoutes(github, storage))
  .use(refreshRoutes)
  .get("/health", async () => {
    const release = await github.getLatest();
    const files = await storage.listFiles();
    return {
      status: "ok",
      latestVersion: release?.version ?? null,
      releaseDate: release?.releaseDate ?? null,
      localFiles: files.length,
      sseClients: sseBroker.count,
    };
  })
  .listen({ port, maxRequestBodySize: 1024 * 1024 * 512 });

console.log(`Update server running at http://${app.server?.hostname}:${app.server?.port}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await stateStore.flush();
    process.exit(0);
  });
}
