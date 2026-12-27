// Inventário de frota + update forçado por terminal. Lógica pura sobre o
// StateStore (injetado) para ser testável sem disco/rede.
import type { StateStore, FleetRecord, ForcedEntry } from "./state-store";

// Limite de terminais no inventário e retenção de registros parados, para
// não deixar `state.json` crescer sem limite (frota nunca "esquece"
// terminais desativados/trocados sem isso).
export const MAX_FLEET_TERMINALS = 2000;
/** Teto de empresas com exigência própria (evita o state.json crescer sem limite). */
export const MAX_FORCED_COMPANIES = 5000;

/**
 * Leitura só de chave própria: `forced`/`forcedCompanies` são objetos comuns e
 * `companyId`/`terminalId` vêm do heartbeat público — sem isso "constructor"
 * ou "toString" achariam uma propriedade do protótipo.
 */
function own<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}
export const FLEET_RETENTION_DAYS = 90;

/** Primeira versão do PDV que trata exigência no Mac (botão de baixar o .dmg). */
const MAC_MANUAL_UPDATE_SINCE = "1.9.8";

export interface HeartbeatInput {
  terminalId: string;
  terminalName: string;
  version: string;
  platform: string;
  arch: string;
  companyId?: string;
  unitId?: string;
  userId?: string;
  userName?: string;
  userEmail?: string;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

/**
 * Se `terminalId` é novo (ainda não está em `s.fleet`) e o inventário já
 * está no limite, remove o registro com `lastSeen` mais antigo (e seu
 * `forced`, se houver) para abrir espaço. Não faz nada para terminais já
 * conhecidos (heartbeat repetido nunca deve evictar ninguém).
 */
function evictOldestIfAtCap(s: { fleet: Record<string, FleetRecord>; forced: Record<string, ForcedEntry> }, terminalId: string): void {
  if (s.fleet[terminalId]) return;
  const ids = Object.keys(s.fleet);
  if (ids.length < MAX_FLEET_TERMINALS) return;

  let oldestId: string | null = null;
  let oldestSeen = "";
  for (const id of ids) {
    const seen = s.fleet[id].lastSeen;
    if (oldestId === null || seen < oldestSeen) {
      oldestId = id;
      oldestSeen = seen;
    }
  }
  if (oldestId !== null) {
    delete s.fleet[oldestId];
    delete s.forced[oldestId];
    console.log(`[fleet] cap de ${MAX_FLEET_TERMINALS} terminais atingido, removido o mais antigo: ${oldestId}`);
  }
}

export function upsertHeartbeat(store: StateStore, input: HeartbeatInput, now: Date = new Date()): FleetRecord {
  const iso = now.toISOString();
  let result!: FleetRecord;
  store.update((s) => {
    evictOldestIfAtCap(s, input.terminalId);
    const prev = s.fleet[input.terminalId];
    // Campos de usuário são substituídos por inteiro: heartbeat sem usuário
    // (deslogado) apaga o usuário anterior.
    const rec: FleetRecord = {
      terminalId: input.terminalId,
      terminalName: input.terminalName,
      version: input.version,
      platform: input.platform,
      arch: input.arch,
      firstSeen: prev?.firstSeen ?? iso,
      lastSeen: iso,
    };
    if (input.companyId) rec.companyId = input.companyId;
    // `prev?.companyId`: registro gravado antes do lastCompanyId existir — sem
    // isso o 1º heartbeat deslogado depois do deploy soltaria a empresa.
    const lastCompanyId = input.companyId ?? prev?.lastCompanyId ?? prev?.companyId;
    if (lastCompanyId) rec.lastCompanyId = lastCompanyId;
    if (input.unitId) rec.unitId = input.unitId;
    if (input.userId) rec.userId = input.userId;
    if (input.userName) rec.userName = input.userName;
    if (input.userEmail) rec.userEmail = input.userEmail;
    s.fleet[input.terminalId] = rec;
    result = rec;
  });
  return result;
}

/** SSE connect: marca visto (e cria registro mínimo se ainda não houve heartbeat). */
export function touchSeen(store: StateStore, terminalId: string, version?: string, now: Date = new Date()): void {
  const iso = now.toISOString();
  store.update((s) => {
    const prev = s.fleet[terminalId];
    if (prev) {
      prev.lastSeen = iso;
      if (version) prev.version = version;
      return;
    }
    evictOldestIfAtCap(s, terminalId);
    s.fleet[terminalId] = {
      terminalId,
      terminalName: terminalId,
      version: version ?? "unknown",
      platform: "unknown",
      arch: "unknown",
      firstSeen: iso,
      lastSeen: iso,
    };
  });
}

export function removeTerminal(store: StateStore, terminalId: string): boolean {
  let removed = false;
  store.update((s) => {
    if (s.fleet[terminalId]) {
      delete s.fleet[terminalId];
      removed = true;
    }
    delete s.forced[terminalId];
  });
  return removed;
}

export type FleetListItem = FleetRecord & {
  online: boolean;
  forcedMinVersion: string | null;
  companyForcedMinVersion: string | null;
  effectiveMinVersion: string | null;
  /** Mac antigo: a exigência não chega nele, só instalando o .dmg à mão. */
  needsManualInstall: boolean;
};

export function listFleet(
  store: StateStore,
  isOnline: (terminalId: string) => boolean,
  opts?: { companyId?: string },
): FleetListItem[] {
  const s = store.get();
  return Object.values(s.fleet)
    .filter((r) => !opts?.companyId || companyKeyOf(r) === opts.companyId)
    .map((r) => {
      const company = companyKeyOf(r);
      return {
        ...r,
        online: isOnline(r.terminalId),
        forcedMinVersion: own(s.forced, r.terminalId)?.minVersion ?? null,
        companyForcedMinVersion: company ? own(s.forcedCompanies, company)?.minVersion ?? null : null,
        effectiveMinVersion: effectiveMinVersion(store, r.terminalId),
        needsManualInstall: isLegacyMac(r),
      };
    })
    .sort((a, b) => (a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0));
}

export function setForced(store: StateStore, terminalId: string, minVersion: string, now: Date = new Date()): ForcedEntry {
  const entry: ForcedEntry = { minVersion, createdAt: now.toISOString() };
  store.update((s) => { s.forced[terminalId] = entry; });
  console.log(`[fleet] update forçado: ${terminalId} → minVersion ${minVersion}`);
  return entry;
}

export function clearForced(store: StateStore, terminalId: string): boolean {
  let removed = false;
  store.update((s) => {
    if (own(s.forced, terminalId)) {
      delete s.forced[terminalId];
      removed = true;
    }
  });
  if (removed) console.log(`[fleet] update forçado removido: ${terminalId}`);
  return removed;
}

/**
 * Remove do inventário os terminais com `lastSeen` mais antigo que
 * `FLEET_RETENTION_DAYS` (e seus `forced`, se houver). Chamado uma vez no
 * boot do servidor, logo após `stateStore.load()`. Retorna quantos foram
 * removidos.
 */
export function pruneFleet(store: StateStore, now: Date = new Date()): number {
  const cutoff = now.getTime() - FLEET_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let removed = 0;
  store.update((s) => {
    for (const [id, rec] of Object.entries(s.fleet)) {
      if (new Date(rec.lastSeen).getTime() < cutoff) {
        delete s.fleet[id];
        delete s.forced[id];
        removed++;
      }
    }
  });
  return removed;
}

/** Empresa do terminal: a atual, ou a última vista (logout não solta a empresa). */
export function companyKeyOf(rec: FleetRecord | undefined): string | null {
  return rec?.companyId ?? rec?.lastCompanyId ?? null;
}

/**
 * PDV de Mac anterior à 1.9.8: diante de uma exigência ele tenta o auto-update,
 * que não existe no Mac (só publicamos .dmg, sem latest-mac.yml), e o modal
 * bloqueia o caixa sem saída. Esses terminais nunca recebem exigência.
 */
export function isLegacyMac(rec: FleetRecord | undefined): boolean {
  return rec?.platform === "darwin" && compareVersions(rec.version, MAC_MANUAL_UPDATE_SINCE) < 0;
}

/** Mac antigo com exigência gravada que não é enviada; o app pode estar travado por um envio anterior. */
export function hasWithheldRequirement(store: StateStore, terminalId: string): boolean {
  return isLegacyMac(store.get().fleet[terminalId]) && requiredMinVersion(store, terminalId) !== null;
}

/** minVersion que o terminal deve receber: a exigida, ou `null` se for Mac antigo. */
export function effectiveMinVersion(store: StateStore, terminalId: string | null): string | null {
  if (terminalId && isLegacyMac(store.get().fleet[terminalId])) return null;
  return requiredMinVersion(store, terminalId);
}

/** minVersion exigida de um terminal = a maior entre global, forçada individual e forçada da empresa. */
function requiredMinVersion(store: StateStore, terminalId: string | null): string | null {
  const s = store.get();
  const company = terminalId ? companyKeyOf(s.fleet[terminalId]) : null;
  const candidates = [
    s.minVersion,
    terminalId ? own(s.forced, terminalId)?.minVersion ?? null : null,
    company ? own(s.forcedCompanies, company)?.minVersion ?? null : null,
  ].filter((v): v is string => !!v);
  if (candidates.length === 0) return null;
  return candidates.reduce((max, v) => (compareVersions(v, max) > 0 ? v : max));
}

/** Tem exigência própria do terminal ou da empresa (além da global). */
export function hasScopedForce(store: StateStore, terminalId: string | null): boolean {
  if (!terminalId) return false;
  const s = store.get();
  if (own(s.forced, terminalId)) return true;
  const company = companyKeyOf(s.fleet[terminalId]);
  return !!company && !!own(s.forcedCompanies, company);
}

export function terminalsOfCompany(store: StateStore, companyId: string): string[] {
  return Object.values(store.get().fleet)
    .filter((r) => companyKeyOf(r) === companyId)
    .map((r) => r.terminalId);
}

export function setCompanyForced(store: StateStore, companyId: string, minVersion: string, now: Date = new Date()): ForcedEntry {
  const entry: ForcedEntry = { minVersion, createdAt: now.toISOString() };
  store.update((s) => { s.forcedCompanies[companyId] = entry; });
  console.log(`[fleet] update forçado por empresa: ${companyId} → minVersion ${minVersion}`);
  return entry;
}

export function clearCompanyForced(store: StateStore, companyId: string): boolean {
  let removed = false;
  store.update((s) => {
    if (own(s.forcedCompanies, companyId)) {
      delete s.forcedCompanies[companyId];
      removed = true;
    }
  });
  if (removed) console.log(`[fleet] update forçado por empresa removido: ${companyId}`);
  return removed;
}
