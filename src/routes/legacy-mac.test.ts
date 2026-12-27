// PDV de Mac anterior à 1.9.8 tenta auto-update num feed que não existe: receber
// exigência de versão trava o caixa sem saída. Ele nunca pode receber uma.
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { Elysia } from "elysia";
import { StateStore } from "../state-store";
import { SSEBroker, sseBroker } from "../sse";
import { upsertHeartbeat, effectiveMinVersion, isLegacyMac, setForced, setCompanyForced, listFleet } from "../fleet";
import { fleetAdminRoutes } from "./fleet-admin";
import { companyAdminRoutes } from "./company-admin";
import { fleetPublicRoutes } from "./fleet-public";
import { minVersionRoutes } from "./min-version";
import { eventRoutes } from "./events";
import { broadcastEmergency, broadcastEmergencyClear } from "../emergency-broadcast";

const CLEAR = "event: emergency-clear\ndata: {}\n\n";
const emergency = (v: string) => `event: emergency\ndata: {"minVersion":"${v}","version":"${v}"}\n\n`;
const json = (body: unknown) => ({
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const terminal = (terminalId: string, platform: string, version: string) => ({
  terminalId, terminalName: terminalId, platform, version, arch: "arm64", companyId: "c1",
});

let secret: string | undefined;
beforeAll(() => { secret = Bun.env.API_SECRET; delete Bun.env.API_SECRET; });
afterAll(() => { if (secret !== undefined) Bun.env.API_SECRET = secret; });

function setup() {
  const store = new StateStore("/dev/null/never.json", { debounceMs: 1e9 });
  const broker = new SSEBroker();
  const got: Record<string, string[]> = {};
  for (const [id, platform, version] of [
    ["mac-old", "darwin", "1.9.7"], ["mac-new", "darwin", "1.9.8"], ["win-old", "win32", "1.9.7"],
  ]) {
    upsertHeartbeat(store, terminal(id, platform, version));
    got[id] = [];
    broker.subscribe((m) => got[id].push(m), { terminalId: id });
  }
  const app = new Elysia()
    .use(fleetAdminRoutes(store, broker))
    .use(companyAdminRoutes(store, broker))
    .use(fleetPublicRoutes(store, broker))
    .use(minVersionRoutes(store));
  const call = (path: string, init?: RequestInit) => app.handle(new Request(`http://localhost${path}`, init));
  return { store, broker, got, call };
}

describe("Mac anterior à 1.9.8", () => {
  it("isLegacyMac só pega darwin abaixo da 1.9.8", () => {
    const { store } = setup();
    const { fleet } = store.get();
    expect([fleet["mac-old"], fleet["mac-new"], fleet["win-old"], undefined].map(isLegacyMac))
      .toEqual([true, false, false, false]);
  });

  it("ignora exigência global, individual e da empresa; os demais seguem obrigados", async () => {
    const { store, call } = setup();
    store.update((s) => { s.minVersion = "1.9.9"; });
    setForced(store, "mac-old", "1.9.9");
    setCompanyForced(store, "c1", "1.9.9");
    const min = async (id: string) => (await (await call(`/min-version.json?terminalId=${id}`)).json()).minVersion;
    expect(await min("mac-old")).toBeNull();
    expect(await min("mac-new")).toBe("1.9.9");
    expect(await min("win-old")).toBe("1.9.9");
  });

  it("forçar o terminal grava, não envia SSE e avisa que precisa instalar à mão", async () => {
    const { store, got, call } = setup();
    const res = await call("/api/fleet/mac-old/force", json({ minVersion: "1.9.9" }));
    expect(await res.json()).toEqual({
      status: "ok", terminalId: "mac-old", minVersion: "1.9.9", online: true, needsManualInstall: true,
    });
    expect(store.get().forced["mac-old"].minVersion).toBe("1.9.9");
    expect(got["mac-old"]).toEqual([]);
  });

  it("forçar a empresa pula só o Mac antigo e conta quantos ficaram de fora", async () => {
    const { got, call } = setup();
    const res = await call("/api/companies/c1/force", json({ minVersion: "1.9.9" }));
    expect(await res.json()).toEqual({
      status: "ok", companyId: "c1", minVersion: "1.9.9", terminals: 3, online: 3, needsManualInstall: 1,
    });
    expect(got["mac-old"]).toEqual([]);
    expect(got["mac-new"]).toEqual([emergency("1.9.9")]);
    expect(got["win-old"]).toEqual([emergency("1.9.9")]);
  });

  it("emergência global pula o Mac antigo, com e sem exigência própria", () => {
    const { store, broker, got } = setup();
    store.update((s) => { s.minVersion = "1.9.9"; });
    broadcastEmergency(store, broker, "1.9.9");
    setForced(store, "mac-old", "1.9.9");
    broadcastEmergency(store, broker, "1.9.9");
    expect(got["mac-old"]).toEqual([]);
    expect(got["win-old"]).toEqual([emergency("1.9.9"), emergency("1.9.9")]);
    store.update((s) => { s.minVersion = null; });
    broadcastEmergencyClear(store, broker);
    expect(got["mac-old"]).toEqual([CLEAR]);
  });

  it("heartbeat solta o Mac travado, mesmo sem exigência gravada (estado perdido no deploy)", async () => {
    const { got, call } = setup();
    for (const [id, platform, version] of [["mac-old", "darwin", "1.9.7"], ["mac-new", "darwin", "1.9.8"], ["win-old", "win32", "1.9.7"]]) {
      await call("/fleet/heartbeat", json(terminal(id, platform, version)));
    }
    expect(got).toEqual({ "mac-old": [CLEAR], "mac-new": [], "win-old": [] });
  });

  it("reconexão SSE solta o Mac travado", async () => {
    const { store } = setup();
    const app = new Elysia().use(eventRoutes(store));
    const read = async (id: string, version: string) => {
      const res = await app.handle(new Request(`http://localhost/events/updates?terminalId=${id}&version=${version}`));
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      sseBroker.sendTo(id, "marker", {});
      let text = "";
      while (!text.includes("marker")) text += dec.decode((await reader.read()).value);
      await reader.cancel();
      return text;
    };
    expect(await read("mac-old", "1.9.7")).toContain(CLEAR);
    expect(await read("win-old", "1.9.7")).not.toContain("emergency-clear");
  });

  it("volta a valer quando o Mac é atualizado à mão para a 1.9.8", async () => {
    const { store, got, call } = setup();
    setForced(store, "mac-old", "1.9.9");
    await call("/fleet/heartbeat", json(terminal("mac-old", "darwin", "1.9.8")));
    expect(effectiveMinVersion(store, "mac-old")).toBe("1.9.9");
    expect(got["mac-old"]).toEqual([emergency("1.9.9")]);
  });

  it("a listagem mostra o forçado gravado, sem exigência efetiva", () => {
    const { store } = setup();
    setForced(store, "mac-old", "1.9.9");
    const item = (id: string) => listFleet(store, () => false).find((t) => t.terminalId === id);
    expect(item("mac-old")).toMatchObject({
      forcedMinVersion: "1.9.9", effectiveMinVersion: null, needsManualInstall: true,
    });
    expect(item("win-old")?.needsManualInstall).toBe(false);
  });
});
