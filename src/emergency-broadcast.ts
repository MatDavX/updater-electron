import type { StateStore } from "./state-store";
import type { SSEBroker } from "./sse";
import { effectiveMinVersion, hasScopedForce, isLegacyMac } from "./fleet";

/**
 * Avisa os apps abertos da emergência global (os fechados pegam via
 * /min-version.json no boot). Terminais com exigência própria (individual ou da
 * empresa) recebem a EFETIVA: mandar o valor global puro regrediria o que já é
 * exigido deles. Mac antigo não recebe nada (ver `isLegacyMac`).
 */
export function broadcastEmergency(store: StateStore, broker: SSEBroker, minVersion: string, version = minVersion): void {
  for (const id of broker.connectedTerminalIds().filter((i) => hasScopedForce(store, i))) {
    const eff = effectiveMinVersion(store, id);
    if (eff) broker.sendTo(id, "emergency", { minVersion: eff, version: eff });
  }
  broker.broadcast("emergency", { minVersion, version }, {
    exclude: (id) => hasScopedForce(store, id) || (id !== null && isLegacyMac(store.get().fleet[id])),
  });
}

/**
 * Fecha o modal nos apps abertos, exceto terminais com exigência própria: eles
 * continuam obrigados, mas o modal pode estar mostrando a global cancelada (que
 * era maior), então recebem o novo efetivo.
 */
export function broadcastEmergencyClear(store: StateStore, broker: SSEBroker): void {
  for (const id of broker.connectedTerminalIds().filter((i) => hasScopedForce(store, i))) {
    const eff = effectiveMinVersion(store, id);
    if (eff) broker.sendTo(id, "emergency", { minVersion: eff, version: eff });
    else broker.sendTo(id, "emergency-clear", {});
  }
  broker.broadcast("emergency-clear", {}, { exclude: (id) => hasScopedForce(store, id) });
}
