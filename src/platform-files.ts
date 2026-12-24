export const PLATFORM_PATTERNS: Record<string, RegExp[]> = {
  win32: [/\.exe$/i, /\.msi$/i, /\.nupkg$/i],
  darwin: [/\.dmg$/i, /\.zip$/i],
  linux: [/\.AppImage$/i, /\.deb$/i, /\.rpm$/i, /\.snap$/i],
};

/** No Mac o electron-updater só instala a partir de .zip; .dmg serve apenas para download manual. */
export const MAC_AUTO_UPDATE = /\.zip$/i;

export type MacArch = "arm64" | "x64";

/** Sem arquitetura informada assume Apple Silicon. */
export function macArch(value: unknown): MacArch {
  return value === "x64" ? "x64" : "arm64";
}

function fileArch(filename: string): MacArch | null {
  if (/[-_.]arm64[-_.]/i.test(filename)) return "arm64";
  if (/[-_.](x64|x86_64)[-_.]/i.test(filename)) return "x64";
  return null;
}

/**
 * Instalador de Mac para a arquitetura pedida: .dmg antes de .zip. Arquivo sem
 * arquitetura no nome é tratado como universal. Nunca devolve o da outra
 * arquitetura: o de arm64 não abre em Mac Intel.
 */
export function pickMacInstaller<T>(files: T[], nameOf: (file: T) => string, arch: MacArch): T | null {
  for (const extension of [/\.dmg$/i, /\.zip$/i]) {
    const candidates = files.filter((f) => extension.test(nameOf(f)));
    const match = candidates.find((f) => fileArch(nameOf(f)) === arch)
      ?? candidates.find((f) => fileArch(nameOf(f)) === null);
    if (match) return match;
  }
  return null;
}
