/**
 * Subdominios por puerto. `web` marca los que nginx sirve por HTTPS; `mc` es
 * solo un nombre para el cliente de Minecraft.
 */
const SUBDOMAIN_MAP: Record<string, { sub: string; web: boolean }> = {
  "25565": { sub: "mc", web: false },
  "30000": { sub: "rolcito", web: true },
  "8080": { sub: "desglosador3000", web: true },
  "8790": { sub: "outwave", web: true },
};

/**
 * Dirección con la que se entra a un servidor. El subdominio se decide por
 * puerto, no por juego: dos servidores del mismo juego en puertos distintos
 * necesitan direcciones distintas.
 *
 * Lo que se abre en el navegador lleva su esquema, para que al pegar la
 * dirección no haya que adivinarlo. Fuera de los subdominios, el esquema es el
 * que el backend vio contestar en el puerto (`web_scheme`): no se supone https,
 * porque una app que sirve HTTP plano daba error de SSL al abrirla.
 */
export function connectAddress(
  port: number,
  hostDomain: string,
  webScheme?: "https" | "http" | null,
): string {
  const mapped = SUBDOMAIN_MAP[String(port)];
  if (mapped) {
    const address = `${mapped.sub}.${hostDomain}`;
    return mapped.web ? `https://${address}` : address;
  }
  const address = `${hostDomain}:${port}`;
  return webScheme ? `${webScheme}://${address}` : address;
}

/** Si la dirección es de las que se abren en el navegador. */
export function isWebAddress(address: string): boolean {
  return /^https?:\/\//.test(address);
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m}m ${s}s`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Convert "2026-02-28T00:44:15Z\tmessage" to "[HH:MM:SS] message" in local time */
export function formatLine(raw: string): string {
  const tabIdx = raw.indexOf("\t");
  if (tabIdx > 0) {
    const iso = raw.slice(0, tabIdx);
    const date = new Date(iso);
    if (!Number.isNaN(date.getTime())) {
      const time = date.toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      return `[${time}] ${raw.slice(tabIdx + 1)}`;
    }
  }
  return raw;
}
