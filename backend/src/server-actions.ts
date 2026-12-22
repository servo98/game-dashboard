import { isValheimImage } from "./adapters/valheim/build-status";
import { clearSteamUpdateState } from "./adapters/valheim/force-update";
import { createBackup } from "./backup";
import { findTemplateByImage } from "./catalog";
import {
  botSettingsQueries,
  getPanelSetting,
  type Server,
  serverQueries,
  serverSessionQueries,
} from "./db";
import {
  getContainerStatus,
  getRunningGameServers,
  markIntentionalStop,
  startGameContainer,
  stopGameContainer,
  watchContainer,
} from "./docker";
import { beginLogWatching, stopJoinableWatcher } from "./joinable-status";
import { clearWebScheme } from "./web-scheme";

// ─── Result type ────────────────────────────────────────────────────────────
// Devuelve un resultado tipado para que el MCP lo mapee a successResult/errorResult
// y las rutas HTTP lo mapeen a códigos de estado.
export type ActionResult<T = unknown> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: string;
      code: "not_found" | "invalid" | "backup_failed" | "docker" | "resource";
    };

// ─── Helper: RAM máxima del contenedor ───────────────────────────────────────
/** RAM máxima (GB) con la que se crea el contenedor: la propia del servidor si
 * la tiene, si no el ajuste general `game_memory_limit_gb`. */
export function effectiveMemoryLimitGb(server: Pick<Server, "memory_limit_gb">): number {
  const own = server.memory_limit_gb;
  if (own != null && Number.isFinite(own) && own > 0) return own;
  return Number(getPanelSetting("game_memory_limit_gb"));
}

const MODPACK_TYPES = new Set(["AUTO_CURSEFORGE", "MODRINTH", "FTBA"]);

// ─── Helper: imagen con la que arranca un servidor ───────────────────────────
/**
 * La imagen que de verdad se usa al arrancar. Coincide con `docker_image` salvo
 * en itzg/minecraft-server, donde el tag de Java sale de la versión de Minecraft.
 * Pura: también la usa la limpieza para saber qué imágenes siguen haciendo falta.
 */
export function resolveImageRef(server: Pick<Server, "docker_image" | "env_vars">): string {
  const dockerImage = server.docker_image;
  if (!dockerImage.startsWith("itzg/minecraft-server")) return dockerImage;

  // Si la DB ya tiene un tag explícito (p. ej. java21), respétalo
  const existingTag = dockerImage.includes(":") ? dockerImage.split(":")[1] : null;
  if (existingTag && /^java\d+$/.test(existingTag)) {
    // El usuario eligió una versión específica de Java en la config — no la sobreescribas
    return `itzg/minecraft-server:${existingTag}`;
  }

  let envVars: Record<string, string> = {};
  try {
    envVars = JSON.parse(server.env_vars) as Record<string, string>;
  } catch {
    // env ilegible: se trata como sin versión
  }
  // Los modpacks sacan la versión de su manifest, así que VERSION no cuenta
  const version = MODPACK_TYPES.has(envVars.TYPE) ? "LATEST" : (envVars.VERSION ?? "LATEST");
  const parts = version.split(".").map(Number);
  const minor = parts[1] ?? 0;
  const patch = parts[2] ?? 0;
  let javaTag = "java21"; // por defecto para latest/moderno
  if (version !== "LATEST" && version !== "SNAPSHOT") {
    if (minor >= 21 || (minor === 20 && patch >= 5)) javaTag = "java21";
    else if (minor >= 18) javaTag = "java17";
    else javaTag = "java8";
  }
  return `itzg/minecraft-server:${javaTag}`;
}

/** Imágenes que necesitan los demás servidores del panel (tengan contenedor o no). */
export function imageRefsOfOtherServers(exceptId: string): string[] {
  return serverQueries.getAll
    .all()
    .filter((s) => s.id !== exceptId)
    .map(resolveImageRef);
}

// ─── Helper: resolución de parámetros de arranque ────────────────────────────
// Puro (salvo el side-effect de persistir volúmenes auto-arreglados): produce la
// imagen/env/volúmenes ya procesados para una fila de servidor. NO toca contenedores.
function resolveStartParams(
  server: Server,
  id: string,
): { image: string; env: Record<string, string>; volumes: Record<string, string> } {
  const envVars = JSON.parse(server.env_vars) as Record<string, string>;
  let volumes = JSON.parse(server.volumes) as Record<string, string>;

  // Asegura que el servidor siempre tenga un volumen — auto-arregla servidores legacy sin uno
  if (Object.keys(volumes).length === 0) {
    // Intenta emparejar la imagen Docker con una plantilla del catálogo para volúmenes correctos
    const template = findTemplateByImage(server.docker_image);
    if (template) {
      // Usa los volúmenes del catálogo pero sustituye el ID del servidor en los host paths
      volumes = Object.fromEntries(
        Object.entries(template.default_volumes).map(([host, container]) => [
          host.replace(new RegExp(`/${template.id}(/|$)`), `/${id}$1`),
          container,
        ]),
      );
    } else {
      volumes = { [`/data/${id}`]: "/data" };
    }
    serverQueries.update.run(
      server.name,
      server.port,
      server.docker_image,
      server.env_vars,
      JSON.stringify(volumes),
      id,
    );
  }

  // Modpacks: auto-detecta versión desde el manifest del modpack, no la sobreescribas
  if (MODPACK_TYPES.has(envVars.TYPE)) {
    delete envVars.VERSION;
  }

  // Inyecta CF_API_KEY desde el env del backend cuando se usan modpacks de CurseForge
  if (envVars.TYPE === "AUTO_CURSEFORGE" && process.env.CF_API_KEY) {
    envVars.CF_API_KEY = process.env.CF_API_KEY;
  }

  // Auto-inyecta SERVER_PORT para servidores Minecraft cuando se usa un puerto no por defecto
  // Esto asegura que itzg/minecraft-server se enlace al puerto correcto con host networking
  if (server.game_type === "minecraft" && server.port !== 25565 && !envVars.SERVER_PORT) {
    envVars.SERVER_PORT = String(server.port);
  }

  const dockerImage = resolveImageRef(server);

  return { image: dockerImage, env: envVars, volumes };
}

// ─── startServer ─────────────────────────────────────────────────────────────
/** Orquestación completa de arranque (tag Java, CF_API_KEY, puerto, volúmenes, sesión, watchers). */
export async function startServer(
  id: string,
): Promise<ActionResult<{ serverId: string; image: string }>> {
  const server = serverQueries.getById.get(id);
  if (!server) return { ok: false, code: "not_found", error: `Server "${id}" not found.` };

  const { image, env, volumes } = resolveStartParams(server, id);

  try {
    // Varios servidores pueden correr a la vez. Antes de arrancar, aplica dos
    // guard-rails sobre los que YA están corriendo (excluyendo a este mismo id):
    //   1. Puerto: con NetworkMode host, dos servidores en el mismo puerto chocan.
    //   2. RAM: la suma de memoria reservada + la del nuevo no debe superar el tope.
    const running = (await getRunningGameServers()).filter((r) => r.name !== id);

    for (const r of running) {
      const other = serverQueries.getById.get(r.name);
      if (other && other.port === server.port) {
        return {
          ok: false,
          code: "resource",
          error: `El puerto ${server.port} ya lo usa el servidor "${other.name}". Cambia el puerto antes de arrancar.`,
        };
      }
    }

    const reservedBytes = running.reduce((sum, r) => sum + r.memoryBytes, 0);
    const perServerGb = effectiveMemoryLimitGb(server);
    const hostLimitGb = Number(getPanelSetting("host_memory_limit_gb"));
    const newBytes = perServerGb * 1024 ** 3;
    const hostLimitBytes = hostLimitGb * 1024 ** 3;
    if (reservedBytes + newBytes > hostLimitBytes) {
      const usedGb = (reservedBytes / 1024 ** 3).toFixed(1);
      return {
        ok: false,
        code: "resource",
        error: `RAM insuficiente: ${usedGb} GB reservados + ${perServerGb} GB del nuevo servidor superan el tope de ${hostLimitGb} GB. Detén otro servidor o sube host_memory_limit_gb.`,
      };
    }

    await startGameContainer(server.id, image, server.port, env, volumes, perServerGb, {
      // Al actualizar se borra la imagen anterior, salvo que otro servidor la use
      keepImageRefs: imageRefsOfOtherServers(server.id),
    });

    // Registra la nueva sesión
    serverSessionQueries.start.run(server.id, Math.floor(Date.now() / 1000));

    // Observa los logs buscando la línea "Done" para detectar cuándo el servidor es joinable
    beginLogWatching(server.id, image);

    // Lo que hablaba el puerto en el arranque anterior ya no vale: una imagen
    // nueva puede haber pasado de HTTP a HTTPS.
    clearWebScheme(server.id);

    // Observa paradas inesperadas (caídas)
    const serverName = server.name;
    const serverId = server.id;
    watchContainer(serverId, async () => {
      serverSessionQueries.stop.run(Math.floor(Date.now() / 1000), "crash", serverId);

      const embed = {
        title: "🔴 Servidor caído",
        description: `El servidor **${serverName}** se ha detenido inesperadamente.`,
        color: 15158332,
        timestamp: new Date().toISOString(),
      };

      // Intenta primero el canal de crashes configurado
      const crashChannelRow = botSettingsQueries.get.get("crashes_channel_id");
      const botToken = process.env.DISCORD_BOT_TOKEN;

      if (crashChannelRow?.value && botToken) {
        try {
          await fetch(`https://discord.com/api/v10/channels/${crashChannelRow.value}/messages`, {
            method: "POST",
            headers: {
              Authorization: `Bot ${botToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ embeds: [embed] }),
          });
          return; // enviado vía bot API, omite el fallback de webhook
        } catch (err) {
          console.error("Failed to send crash notification via bot:", err);
        }
      }

      // Fallback a webhook
      const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
      if (webhookUrl) {
        try {
          await fetch(webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ embeds: [embed] }),
          });
        } catch (err) {
          console.error("Failed to send crash webhook:", err);
        }
      }
    });

    return { ok: true, data: { serverId: server.id, image } };
  } catch (err) {
    return { ok: false, code: "docker", error: (err as Error).message };
  }
}

// ─── stopServer ──────────────────────────────────────────────────────────────
/**
 * Detiene un servidor concreto por id (joinable watcher + parada intencional + parada de
 * contenedor + cierre de sesión). Si `opts.backup` es true y el servidor está corriendo,
 * hace backup primero y aborta con `backup_failed` si este falla.
 */
export async function stopServer(
  id: string,
  reason = "user",
  opts: { backup?: boolean } = {},
): Promise<ActionResult<{ serverId: string }>> {
  // Backup antes de parar (solo si corre y se pidió). Un servidor parado no tiene
  // nada vivo que respaldar, así que se omite.
  if (opts.backup) {
    const status = await getContainerStatus(id);
    if (status === "running") {
      try {
        await createBackup(id);
      } catch (err) {
        return {
          ok: false,
          code: "backup_failed",
          error: `Backup failed before stopping: ${(err as Error).message}`,
        };
      }
    }
  }

  try {
    stopJoinableWatcher(id);
    markIntentionalStop(id);
    await stopGameContainer(id);
    serverSessionQueries.stop.run(Math.floor(Date.now() / 1000), reason, id);
    return { ok: true, data: { serverId: id } };
  } catch (err) {
    return { ok: false, code: "docker", error: (err as Error).message };
  }
}

// ─── updateServerConfig ──────────────────────────────────────────────────────
/**
 * Merge-patch de env_vars y/o cambio de docker_image solo en la DB (surte efecto en el siguiente arranque).
 * Hace backup primero cuando `backup` es true (por defecto true para llamadas destructivas del MCP).
 */
export async function updateServerConfig(
  id: string,
  patch: { docker_image?: string; env_vars?: Record<string, string | null> },
  opts: { backup?: boolean } = {},
): Promise<ActionResult<{ env_vars: Record<string, string>; docker_image: string }>> {
  const server = serverQueries.getById.get(id);
  if (!server) return { ok: false, code: "not_found", error: `Server "${id}" not found.` };

  // Backup antes de modificar (a menos que se desactive explícitamente)
  if (opts.backup !== false) {
    try {
      await createBackup(id);
    } catch (err) {
      return {
        ok: false,
        code: "backup_failed",
        error: `Backup failed before update: ${(err as Error).message}`,
      };
    }
  }

  // Merge de env_vars sobre los existentes; null elimina la clave
  const cur = JSON.parse(server.env_vars) as Record<string, string>;
  if (patch.env_vars) {
    for (const [key, value] of Object.entries(patch.env_vars)) {
      if (value === null) {
        delete cur[key];
      } else {
        cur[key] = String(value);
      }
    }
  }

  const dockerImage = patch.docker_image ?? server.docker_image;

  serverQueries.update.run(
    server.name,
    server.port,
    dockerImage,
    JSON.stringify(cur),
    server.volumes,
    id,
  );

  return { ok: true, data: { env_vars: cur, docker_image: dockerImage } };
}

// ─── restartServer ───────────────────────────────────────────────────────────
/** restart = (backup si está corriendo) → stopServer(id,"restart") si corre → startServer(id). */
export async function restartServer(
  id: string,
  opts: { backup?: boolean } = {},
): Promise<ActionResult<{ serverId: string; image: string }>> {
  const server = serverQueries.getById.get(id);
  if (!server) return { ok: false, code: "not_found", error: `Server "${id}" not found.` };

  const status = await getContainerStatus(id);
  const isRunning = status === "running";

  // Backup una sola vez al inicio si el servidor corre (evita doble backup en el stop interno)
  if (isRunning && opts.backup !== false) {
    try {
      await createBackup(id);
    } catch (err) {
      return {
        ok: false,
        code: "backup_failed",
        error: `Backup failed before restart: ${(err as Error).message}`,
      };
    }
  }

  // Si está corriendo, párralo primero (sin backup, ya lo hicimos arriba)
  if (isRunning) {
    const stopped = await stopServer(id, "restart");
    if (!stopped.ok) return stopped;
  }

  // Arranca (= start si estaba parado)
  return startServer(id);
}

// ─── forceUpdateServer ───────────────────────────────────────────────────────
/**
 * Fuerza la actualización de un server de Valheim desatascando steamcmd.
 *
 * Un reinicio normal NO sirve cuando el update quedó a medias: el contenedor
 * relee el mismo appmanifest roto, aborta en segundos y loguea que ya está al
 * día. Hay que borrar ese estado con el contenedor parado y volver a arrancar,
 * que es cuando el updater baja la build buena.
 */
export async function forceUpdateServer(
  id: string,
): Promise<ActionResult<{ serverId: string; removed: string[] }>> {
  const server = serverQueries.getById.get(id);
  if (!server) return { ok: false, code: "not_found", error: `Server "${id}" not found.` };

  if (!isValheimImage(server.docker_image)) {
    return {
      ok: false,
      code: "invalid",
      error: "Forzar actualización solo aplica a servidores de Valheim.",
    };
  }

  const status = await getContainerStatus(id);
  const isRunning = status === "running";

  // El mundo vive en otro volumen del que vamos a tocar, pero esto reinicia el
  // server: si hay gente dentro, un backup fresco cuesta segundos.
  if (isRunning) {
    try {
      await createBackup(id);
    } catch (err) {
      return {
        ok: false,
        code: "backup_failed",
        error: `Backup failed before update: ${(err as Error).message}`,
      };
    }

    const stopped = await stopServer(id, "restart");
    if (!stopped.ok) return stopped;
  }

  let removed: string[];
  try {
    ({ removed } = clearSteamUpdateState(JSON.parse(server.volumes) as Record<string, string>));
  } catch (err) {
    // Si la limpieza falla dejamos el server como estaba: parado sin motivo es
    // peor que viejo. Lo devolvemos a arrancar antes de reportar el error.
    if (isRunning) await startServer(id);
    return { ok: false, code: "invalid", error: (err as Error).message };
  }

  const started = await startServer(id);
  if (!started.ok) return started;

  return { ok: true, data: { serverId: id, removed } };
}

// ─── Alta de servidores ─────────────────────────────────────────────────────

/**
 * Referencia de imagen Docker. Admite registry opcional con puerto
 * (localhost:5000/img, ghcr.io/owner/img), repo multi-segmento, y tag o digest.
 */
export const IMAGE_REF_RE =
  /^([a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?\/)?[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*(:[a-zA-Z0-9._-]+)?(@sha256:[a-f0-9]{64})?$/;

/** El ID acaba siendo nombre de contenedor y ruta en disco. */
const SERVER_ID_RE = /^[a-z0-9_-]+$/;

export type CreateServerInput = {
  id: string;
  name: string;
  docker_image: string;
  port: number;
  game_type?: string;
  env_vars?: Record<string, string>;
  volumes?: Record<string, string>;
  icon?: string | null;
};

export type CreatedServer = {
  id: string;
  name: string;
  game_type: string;
  docker_image: string;
  port: number;
  volumes: Record<string, string>;
  /**
   * Otros servidores configurados con el mismo puerto. No es un error: el panel
   * tiene a propósito dos Minecraft en el 25565 que nunca corren a la vez. Se
   * informa para que quien crea el servidor sepa que no podrán convivir.
   */
  port_shared_with: string[];
};

/**
 * Da de alta un servidor en el panel. No toca Docker: deja la fila lista para
 * que startServer haga el resto.
 *
 * Vive aquí y no en la ruta HTTP porque el MCP necesita exactamente las mismas
 * validaciones; duplicarlas es la forma más rápida de que se separen.
 */
export function createServer(input: CreateServerInput): ActionResult<CreatedServer> {
  const id = input.id.trim();
  const name = input.name.trim();
  const image = input.docker_image.trim();

  if (!id || !SERVER_ID_RE.test(id)) {
    return {
      ok: false,
      code: "invalid",
      error: "El identificador solo admite minúsculas, números, guiones y guiones bajos.",
    };
  }
  if (!name) {
    return { ok: false, code: "invalid", error: "Falta el nombre del servidor." };
  }
  if (!image || !IMAGE_REF_RE.test(image)) {
    return { ok: false, code: "invalid", error: `Referencia de imagen no válida: ${image}` };
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    return { ok: false, code: "invalid", error: "El puerto debe ser un entero entre 1 y 65535." };
  }

  if (serverQueries.getById.get(id)) {
    return { ok: false, code: "invalid", error: `Ya existe un servidor con el id "${id}".` };
  }

  const gameType = input.game_type?.trim() || "other";
  const envVars = input.env_vars ?? {};

  // Sin volúmenes explícitos: los del catálogo si la imagen es conocida,
  // reapuntados al id nuevo; si no, un /data propio.
  let volumes = input.volumes ?? {};
  if (Object.keys(volumes).length === 0) {
    const tpl = findTemplateByImage(image);
    volumes = tpl
      ? Object.fromEntries(
          Object.entries(tpl.default_volumes).map(([host, container]) => [
            host.replace(new RegExp(`/${tpl.id}(/|$)`), `/${id}$1`),
            container,
          ]),
        )
      : { [`/data/${id}`]: "/data" };
  }

  const portSharedWith = serverQueries.getAll
    .all()
    .filter((s) => s.port === input.port)
    .map((s) => s.id);

  try {
    serverQueries.insert.run(
      id,
      name,
      gameType,
      image,
      input.port,
      JSON.stringify(envVars),
      JSON.stringify(volumes),
      input.icon ?? null,
    );
  } catch (_err) {
    return { ok: false, code: "resource", error: "No se pudo dar de alta el servidor." };
  }

  return {
    ok: true,
    data: {
      id,
      name,
      game_type: gameType,
      docker_image: image,
      port: input.port,
      volumes,
      port_shared_with: portSharedWith,
    },
  };
}

/** Servidores que ya están corriendo y ocupan un puerto dado. */
export async function runningOnPort(port: number, exceptId?: string): Promise<string[]> {
  const runningIds = new Set((await getRunningGameServers()).map((c) => c.id));
  return serverQueries.getAll
    .all()
    .filter((s) => s.port === port && s.id !== exceptId && runningIds.has(s.id))
    .map((s) => s.id);
}
