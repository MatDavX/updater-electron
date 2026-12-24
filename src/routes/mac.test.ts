import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Elysia } from "elysia";
import { GitHubCache } from "../github";
import { Storage } from "../storage";
import { downloadRoutes } from "./download";
import { updateRoutes } from "./update";
import { versionRoutes } from "./version";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "mac-")); process.env.RELEASES_DIR = dir; });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); delete process.env.RELEASES_DIR; });

async function setup(local: string[], assets: string[] = [], manifest = "") {
  for (const f of local) await Bun.write(join(dir, f), f);
  const release = {
    version: "1.9.8",
    releaseDate: "2026-12-24T00:00:00Z",
    notes: "",
    assets: assets.map((name) => ({ name, url: `https://github.example/${name}`, size: 1 })),
  };
  // Busca de assets real; só a rede é substituída.
  const github = Object.assign(Object.create(GitHubCache.prototype), {
    getLatest: async () => release,
    getRelease: async () => release,
    fetchAssetText: async () => manifest,
  }) as GitHubCache;
  const storage = new Storage();
  const app = new Elysia()
    .use(versionRoutes(github, storage))
    .use(updateRoutes(github, storage))
    .use(downloadRoutes(github, storage));
  return (path: string) => app.handle(new Request(`http://localhost${path}`));
}

const DMGS = ["Papaya-PDV-1.9.8-arm64.dmg", "Papaya-PDV-1.9.8-x64.dmg"];

describe("GET /latest-mac.yml", () => {
  it("não anuncia release que só tem .dmg local", async () => {
    const get = await setup(DMGS);
    expect((await get("/latest-mac.yml")).status).toBe(404);
  });

  it("não repassa manifesto do GitHub de release sem .zip", async () => {
    const get = await setup([], [...DMGS, "latest-mac.yml"], "version: 1.9.8\n");
    expect((await get("/latest-mac.yml")).status).toBe(404);
  });

  it("anuncia o .zip quando existe, mesmo com .dmg ao lado", async () => {
    const get = await setup([...DMGS, "Papaya-PDV-1.9.8-arm64.zip"]);
    const res = await get("/latest-mac.yml");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("path: download/Papaya-PDV-1.9.8-arm64.zip");
  });

  it("não afeta o feed do Windows", async () => {
    const get = await setup([...DMGS, "Papaya-PDV-1.9.8-Setup.exe"]);
    expect(await (await get("/latest.yml")).text()).toContain("path: download/Papaya-PDV-1.9.8-Setup.exe");
  });
});

for (const [origin, local, assets] of [["local", DMGS, []], ["GitHub", [], DMGS]] as const) {
  describe(`GET /download/latest/darwin (${origin})`, () => {
    it.each([
      ["", "arm64"],
      ["?arch=arm64", "arm64"],
      ["?arch=x64", "x64"],
    ])("%s entrega o .dmg de %s", async (query, arch) => {
      const get = await setup([...local], [...assets]);
      const res = await get(`/download/latest/darwin${query}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(`/download/Papaya-PDV-1.9.8-${arch}.dmg`);
    });
  });
}

describe("GET /download/latest/darwin sem a arquitetura pedida", () => {
  it("responde 404 em vez de entregar o da outra arquitetura", async () => {
    const get = await setup(["Papaya-PDV-1.9.8-arm64.dmg"]);
    expect((await get("/download/latest/darwin?arch=x64")).status).toBe(404);
  });

  it("aceita arquivo sem arquitetura no nome como universal", async () => {
    const get = await setup(["Papaya-PDV-1.9.8.dmg"]);
    expect((await get("/download/latest/darwin?arch=x64")).headers.get("location")).toBe("/download/Papaya-PDV-1.9.8.dmg");
  });

  it("ignora .dmg de outra versão", async () => {
    const get = await setup(["Papaya-PDV-1.9.7-arm64.dmg"]);
    expect((await get("/download/latest/darwin")).status).toBe(404);
  });
});

describe("GET /latest-version", () => {
  it("devolve o instalador do Mac quando pedido", async () => {
    const get = await setup([...DMGS, "Papaya-PDV-1.9.8-Setup.exe"]);
    expect(await (await get("/latest-version?platform=darwin&arch=x64")).json()).toMatchObject({
      version: "1.9.8", platform: "darwin", arch: "x64", filename: "Papaya-PDV-1.9.8-x64.dmg",
    });
  });

  it("continua devolvendo o do Windows por padrão", async () => {
    const get = await setup([...DMGS, "Papaya-PDV-1.9.8-Setup.exe"]);
    const body = await (await get("/latest-version")).json() as Record<string, unknown>;
    expect(body).toMatchObject({ platform: "win32", filename: "Papaya-PDV-1.9.8-Setup.exe" });
    expect(body).not.toHaveProperty("arch");
  });
});
