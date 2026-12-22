import { existsSync } from "fs";
import { Hono } from "hono";
import { execRconCommand } from "../adapters/minecraft/rcon";
import { getValheimPlayers } from "../adapters/valheim";
import { isValheimImage, readValheimBuildStatus } from "../adapters/valheim/build-status";
import {
  createBackup,
  deleteBackupFile,
  getBackupFilePath,
  parseBackupExclude,
  restoreBackup,
} from "../backup";
import { findTemplate, GAME_CATALOG } from "../catalog";
import type { Session } from "../db";
import {
  backupQueries,
  getPanelSetting,
  serverQueries,
  serverSessionQueries,
  userServerAccessQueries,
} from "../db";
import {
  getContainerStatus,
  getRunningGameServers,
  streamContainerLogs,
  streamContainerStats,
} from "../docker";
import { getJoinableStatus } from "../joinable-status";
import {
  requireAdmin,
  requireApproved,
  requireAuth,
  requireAuthOrBotKey,
  requireServerAccess,
} from "../middleware/auth";
import { createServer, forceUpdateServer, startServer, stopServer } from "../server-actions";
import { deleteServer, findOrphans, removeOrphans } from "../server-cleanup";
import { resolveWebScheme } from "../web-scheme";

const servers = new Hono<{
  Variables: { session: Session; isBotRequest?: boolean; role?: string; discordId?: string };
}>();

// Game catalog — public
servers.get("/catalog", (c) => {
  const search = c.req.query("search")?.toLowerCase();
  if (search) {
    const filtered = GAME_CATALOG.filter(
      (t) => t.name.toLowerCase().includes(search) || t.id.toLowerCase().includes(search),
    );
    return c.json(filtered);
  }
  return c.json(GAME_CATALOG);
});

// Create a new server from catalog template or custom config (admin only)
servers.post("/", requireAuth, requireApproved, requireAdmin, async (c) => {
  const body = await c.req.json<{
    template_id?: string;
    id?: string;
    name?: string;
    game_type?: string;
    docker_image?: string;
    port?: number;
    env_vars?: Record<string, string>;
    volumes?: Record<string, string>;
    icon?: string;
  }>();

  let id: string;
  let name: string;
  let game_type: string;
  let docker_image: string;
  let port: number;
  let env_vars: Record<string, string>;
  let volumes: Record<string, string>;
  let icon: string | null;

  if (body.template_id) {
    const template = findTemplate(body.template_id);
    if (!template) return c.json({ error: "Template not found" }, 404);

    id = body.id ?? template.id;
    name = body.name ?? template.name;
    game_type = template.category;
    docker_image = body.docker_image ?? template.docker_image;
    port = body.port ?? template.default_port;
    env_vars = { ...template.default_env, ...(body.env_vars ?? {}) };
    // When using a different ID than the template, remap volume host paths
    // so each server gets its own data directory (e.g. /data/minecraft-2 instead of /data/minecraft)
    if (body.volumes) {
      volumes = body.volumes;
    } else if (id !== template.id) {
      volumes = Object.fromEntries(
        Object.entries(template.default_volumes).map(([host, container]) => [
          host.replace(new RegExp(`/${template.id}(/|$)`), `/${id}$1`),
          container,
        ]),
      );
    } else {
      volumes = { ...template.default_volumes };
    }
    icon = body.icon ?? template.icon;
  } else {
    if (!body.id || !body.name || !body.docker_image || !body.port) {
      return c.json({ error: "Missing required fields: id, name, docker_image, port" }, 400);
    }
    id = body.id;
    name = body.name;
    game_type = body.game_type ?? "other";
    docker_image = body.docker_image;
    port = body.port;
    env_vars = body.env_vars ?? {};
    volumes = body.volumes ?? {};
    icon = body.icon ?? null;
  }

  // Validación, volúmenes por defecto y alta viven en createServer: el MCP crea
  // servidores por el mismo camino, y tener dos copias de estas reglas es la
  // forma más rápida de que se separen.
  const created = createServer({
    id,
    name,
    game_type,
    docker_image,
    port,
    env_vars,
    volumes,
    icon,
  });

  if (!created.ok) {
    // "Ya existe" es un conflicto, no una petición mal formada.
    const status = created.error.includes("Ya existe un servidor") ? 409 : 400;
    return c.json({ error: created.error }, status);
  }

  return c.json({ ok: true, server: created.data });
});

// Restos de servidores que ya no existen (admin). Van antes de las rutas /:id.
servers.get("/orphans", requireAuth, requireApproved, requireAdmin, async (c) => {
  try {
    return c.json(await findOrphans());
  } catch (err) {
    console.error("Orphans error:", err);
    return c.json({ error: "No se pudieron listar los restos" }, 500);
  }
});

servers.post("/orphans/cleanup", requireAuth, requireApproved, requireAdmin, async (c) => {
  try {
    return c.json(await removeOrphans());
  } catch (err) {
    console.error("Orphan cleanup error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// Delete a server — only when stopped (admin only). No deja nada: contenedor,
// imagen sin uso, datos, respaldos, banner y filas (ver server-cleanup.ts).
servers.delete("/:id", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();

  const result = await deleteServer(id);
  if (!result.ok) {
    if (result.code === "not_found") return c.json({ error: "Server not found" }, 404);
    if (result.code === "invalid") return c.json({ error: result.error }, 400);
    console.error("Delete error:", result.error);
    return c.json({ error: result.error }, 500);
  }

  return c.json({ ok: true, removed: result.data });
});

// Both dashboard users and bot can list servers (filtered by access for regular users)
servers.get("/", requireAuthOrBotKey, requireApproved, async (c) => {
  let rows = serverQueries.getAll.all();

  // Filter for non-admin users: only show servers they have access to
  const isBotRequest = !!c.get("isBotRequest");
  const role = c.get("role") as string | undefined;
  if (!isBotRequest && role !== "admin") {
    const discordId = c.get("discordId") as string;
    const access = userServerAccessQueries.listByUser.all(discordId);
    const accessSet = new Set(access.map((a) => a.server_id));
    rows = rows.filter((r) => accessSet.has(r.id));
  }

  const result = await Promise.all(
    rows.map(async (row) => {
      const status = await getContainerStatus(row.id);
      return {
        id: row.id,
        name: row.name,
        game_type: row.game_type,
        docker_image: row.docker_image,
        port: row.port,
        status,
        joinable: status === "running" ? getJoinableStatus(row.id) : null,
        // Qué habla su puerto (https, http o nada web): con esto se arma la
        // dirección, en vez de suponer https por el tipo de juego.
        web_scheme:
          status === "running" ? await resolveWebScheme(row.id, row.port, row.docker_image) : null,
        // Solo Valheim sabe decir su versión: el resto de imágenes no dejan
        // rastro legible de qué build tienen instalada.
        update_state: isValheimImage(row.docker_image)
          ? readValheimBuildStatus(JSON.parse(row.volumes) as Record<string, string>).state
          : null,
        banner_path: row.banner_path ?? null,
        accent_color: row.accent_color ?? null,
        icon: row.icon ?? null,
      };
    }),
  );
  return c.json(result);
});

// Start a game server — auth required (dashboard) OR bot key
servers.post(
  "/:id/start",
  requireAuthOrBotKey,
  requireApproved,
  requireServerAccess(),
  async (c) => {
    const { id } = c.req.param();
    const server = serverQueries.getById.get(id);
    if (!server) return c.json({ error: "Server not found" }, 404);

    const result = await startServer(id);
    if (!result.ok) {
      if (result.code === "not_found") return c.json({ error: "Server not found" }, 404);
      // Puerto en conflicto o RAM insuficiente → 409 con el mensaje real para la UI
      if (result.code === "resource") return c.json({ error: result.error }, 409);
      console.error("Start error:", result.error);
      return c.json({ error: "Failed to start server" }, 500);
    }

    return c.json({ ok: true, message: `${server.name} started` });
  },
);

// Stop active game server
servers.post(
  "/:id/stop",
  requireAuthOrBotKey,
  requireApproved,
  requireServerAccess(),
  async (c) => {
    const { id } = c.req.param();

    // Special "active" pseudo-id — solo válido si hay exactamente UN server corriendo
    if (id === "active") {
      const running = await getRunningGameServers();
      if (running.length === 0) return c.json({ ok: true, message: "No server running" });
      if (running.length > 1) {
        return c.json({ error: "Multiple servers running. Specify a server id to stop." }, 400);
      }
      const result = await stopServer(running[0].name);
      if (!result.ok) {
        console.error("Stop error:", result.error);
        return c.json({ error: "Failed to stop server" }, 500);
      }
      return c.json({ ok: true, message: `${running[0].name} stopped` });
    }

    const server = serverQueries.getById.get(id);
    if (!server) return c.json({ error: "Server not found" }, 404);

    const result = await stopServer(id);
    if (!result.ok) {
      console.error("Stop error:", result.error);
      return c.json({ error: "Failed to stop server" }, 500);
    }
    return c.json({ ok: true, message: `${server.name} stopped` });
  },
);

// Fuerza la actualización de Valheim (desatasca steamcmd y reinicia)
servers.post(
  "/:id/force-update",
  requireAuthOrBotKey,
  requireApproved,
  requireServerAccess(),
  async (c) => {
    const { id } = c.req.param();

    const result = await forceUpdateServer(id);
    if (!result.ok) {
      if (result.code === "not_found") return c.json({ error: "Server not found" }, 404);
      if (result.code === "invalid") return c.json({ error: result.error }, 400);
      if (result.code === "backup_failed") return c.json({ error: result.error }, 500);
      console.error("Force update error:", result.error);
      return c.json({ error: "Failed to update server" }, 500);
    }

    return c.json({ ok: true, message: "Actualización forzada: el servidor está reinstalando." });
  },
);

// Live logs via Server-Sent Events
servers.get("/:id/logs", requireAuth, requireApproved, requireServerAccess(), async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const status = await getContainerStatus(id);
  if (status !== "running") {
    return c.json({ error: "Server is not running" }, 400);
  }

  const abortController = new AbortController();

  c.req.raw.signal.addEventListener("abort", () => {
    abortController.abort();
  });

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      try {
        for await (const line of streamContainerLogs(id, abortController.signal)) {
          if (abortController.signal.aborted) break;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
        }
      } catch (_err) {
        if (!abortController.signal.aborted) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify("[Log stream ended]")}\n\n`));
        }
      } finally {
        controller.close();
      }
    },
    cancel() {
      abortController.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

// Real-time CPU/RAM stats via Server-Sent Events
servers.get("/:id/stats", requireAuth, requireApproved, requireServerAccess(), async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const status = await getContainerStatus(id);
  if (status !== "running") {
    return c.json({ error: "Server is not running" }, 400);
  }

  const abortController = new AbortController();

  c.req.raw.signal.addEventListener("abort", () => {
    abortController.abort();
  });

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      try {
        for await (const stats of streamContainerStats(id, abortController.signal)) {
          if (abortController.signal.aborted) break;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(stats)}\n\n`));
        }
      } catch (_err) {
        if (!abortController.signal.aborted) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ error: "Stats stream ended" })}\n\n`),
          );
        }
      } finally {
        controller.close();
      }
    },
    cancel() {
      abortController.abort();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
});

// Get editable config for a server (admin only)
servers.get("/:id/config", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  return c.json({
    name: server.name,
    port: server.port,
    docker_image: server.docker_image,
    env_vars: JSON.parse(server.env_vars) as Record<string, string>,
    volumes: JSON.parse(server.volumes) as Record<string, string>,
    banner_path: server.banner_path ?? null,
    accent_color: server.accent_color ?? null,
    memory_limit_gb: server.memory_limit_gb ?? null,
    // Para que el editor muestre qué valor aplica cuando el propio está vacío
    default_memory_limit_gb: Number(getPanelSetting("game_memory_limit_gb")),
    backup_exclude: readBackupExclude(server.backup_exclude),
  });
});

function readBackupExclude(stored: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(stored || "[]");
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/** RAM máxima por servidor: null/"" = usa la general; si no, número en (0, 64]. */
const MAX_SERVER_MEMORY_GB = 64;
function parseMemoryLimit(value: unknown): { ok: true; value: number | null } | { ok: false } {
  if (value === null || value === "") return { ok: true, value: null };
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_SERVER_MEMORY_GB) return { ok: false };
  return { ok: true, value: n };
}

// Update editable config for a server (admin only)
servers.put("/:id/config", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const body = await c.req.json<{
    name?: string;
    port?: number;
    docker_image: string;
    env_vars: Record<string, string>;
    volumes?: Record<string, string>;
    accent_color?: string | null;
    memory_limit_gb?: number | string | null;
    backup_exclude?: string[];
  }>();

  // Valida antes de escribir nada para no dejar la config a medias
  let memoryLimit: number | null | undefined;
  if (body.memory_limit_gb !== undefined) {
    const parsed = parseMemoryLimit(body.memory_limit_gb);
    if (!parsed.ok) {
      return c.json(
        {
          error: `La RAM máxima debe ser un número mayor que 0 y hasta ${MAX_SERVER_MEMORY_GB} GB`,
        },
        400,
      );
    }
    memoryLimit = parsed.value;
  }

  const name = body.name?.trim() || server.name;
  const port = body.port ?? server.port;
  const volumes = body.volumes ?? (JSON.parse(server.volumes) as Record<string, string>);

  // Las exclusiones se validan contra los volúmenes que van a quedar guardados
  let backupExclude: string[] | undefined;
  if (body.backup_exclude !== undefined) {
    const parsed = parseBackupExclude(body.backup_exclude, volumes);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    backupExclude = parsed.paths;
  }

  serverQueries.update.run(
    name,
    port,
    body.docker_image,
    JSON.stringify(body.env_vars),
    JSON.stringify(volumes),
    id,
  );

  // Update theme accent color if provided
  if (body.accent_color !== undefined) {
    serverQueries.updateTheme.run(server.banner_path, body.accent_color, id);
  }

  if (memoryLimit !== undefined) {
    serverQueries.updateMemoryLimit.run(memoryLimit, id);
  }

  if (backupExclude !== undefined) {
    serverQueries.updateBackupExclude.run(JSON.stringify(backupExclude), id);
  }

  return c.json({ ok: true });
});

// Upload custom banner image (admin only)
servers.post("/:id/banner", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return c.json({ error: "Expected multipart/form-data" }, 400);
  }

  const formData = await c.req.formData();
  const file = formData.get("banner");
  if (!file || !(file instanceof File)) {
    return c.json({ error: "No banner file provided" }, 400);
  }

  // Validate size (5MB max)
  if (file.size > 5 * 1024 * 1024) {
    return c.json({ error: "File too large (max 5MB)" }, 400);
  }

  // Validate type
  const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
  if (!allowedTypes.includes(file.type)) {
    return c.json({ error: "Invalid file type. Allowed: JPEG, PNG, WebP" }, 400);
  }

  const ext = file.type === "image/jpeg" ? "jpg" : file.type === "image/png" ? "png" : "webp";
  const dataDir = process.env.DATA_DIR ?? "/data";
  const bannerDir = `${dataDir}/banners`;

  // Ensure directory exists
  const { mkdirSync } = await import("fs");
  mkdirSync(bannerDir, { recursive: true });

  const filename = `${id}.${ext}`;
  const filePath = `${bannerDir}/${filename}`;

  // Write file
  const buffer = await file.arrayBuffer();
  await Bun.write(filePath, buffer);

  // Update DB
  const bannerPath = `/api/servers/${id}/banner`;
  serverQueries.updateTheme.run(bannerPath, server.accent_color, id);

  return c.json({ ok: true, banner_path: bannerPath });
});

// Serve banner image
servers.get("/:id/banner", async (c) => {
  const { id } = c.req.param();
  const dataDir = process.env.DATA_DIR ?? "/data";
  const bannerDir = `${dataDir}/banners`;

  // Try each extension
  for (const ext of ["jpg", "png", "webp"]) {
    const filePath = `${bannerDir}/${id}.${ext}`;
    const file = Bun.file(filePath);
    if (await file.exists()) {
      const mimeMap: Record<string, string> = {
        jpg: "image/jpeg",
        png: "image/png",
        webp: "image/webp",
      };
      return new Response(file.stream(), {
        headers: {
          "Content-Type": mimeMap[ext],
          "Cache-Control": "public, max-age=3600",
        },
      });
    }
  }

  return c.json({ error: "No banner found" }, 404);
});

// Delete custom banner (admin only)
servers.delete("/:id/banner", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const dataDir = process.env.DATA_DIR ?? "/data";
  const bannerDir = `${dataDir}/banners`;
  const { unlinkSync } = await import("fs");

  // Remove any existing banner file
  for (const ext of ["jpg", "png", "webp"]) {
    try {
      unlinkSync(`${bannerDir}/${id}.${ext}`);
    } catch (_) {
      /* not found */
    }
  }

  // Clear from DB
  serverQueries.updateTheme.run(null, server.accent_color, id);

  return c.json({ ok: true });
});

// Session history for a server
servers.get("/:id/history", requireAuth, requireApproved, requireServerAccess(), async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const sessions = serverSessionQueries.history.all(id);
  const formatted = sessions.map((s) => ({
    id: s.id,
    started_at: s.started_at,
    stopped_at: s.stopped_at,
    duration_seconds: s.stopped_at ? s.stopped_at - s.started_at : null,
    stop_reason: s.stop_reason,
  }));

  return c.json(formatted);
});

// Online players — Minecraft via RCON "list", Valheim via A2S + logs
servers.get("/:id/players", requireAuth, requireApproved, requireServerAccess(), async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const isMinecraft = server.docker_image.includes("itzg/minecraft-server");
  const isValheim = server.docker_image.includes("valheim-server");
  if (!isMinecraft && !isValheim) {
    return c.json({ error: "Player list is not available for this game" }, 400);
  }

  const status = await getContainerStatus(id);
  if (status !== "running") {
    return c.json({ error: "Server is not running" }, 400);
  }

  if (isValheim) {
    try {
      return c.json(await getValheimPlayers(id, server.port));
    } catch (err) {
      console.error("Players error (valheim):", err);
      return c.json({ error: "Failed to get player list" }, 500);
    }
  }

  try {
    const raw = await execRconCommand(id, "list");
    // MC format: "There are X of a max of Y players online: player1, player2"
    const match = raw.match(/There are (\d+) of a max of (\d+) players online:\s*(.*)/);
    if (match) {
      const count = parseInt(match[1], 10);
      const max = parseInt(match[2], 10);
      const online =
        count > 0
          ? match[3]
              .split(",")
              .map((p) => p.trim())
              .filter(Boolean)
          : [];
      return c.json({ online, count, max });
    }
    // Fallback: couldn't parse, return raw
    return c.json({ online: [], count: 0, max: 0, raw });
  } catch (err) {
    console.error("Players error:", err);
    return c.json({ error: "Failed to get player list" }, 500);
  }
});

// Execute RCON command (admin only)
servers.post("/:id/command", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  if (!server.docker_image.includes("itzg/minecraft-server")) {
    return c.json({ error: "Commands are only available for Minecraft servers" }, 400);
  }

  const status = await getContainerStatus(id);
  if (status !== "running") {
    return c.json({ error: "Server is not running" }, 400);
  }

  const body = await c.req.json<{ command: string }>();
  if (!body.command?.trim()) {
    return c.json({ error: "Command is required" }, 400);
  }

  try {
    const output = await execRconCommand(id, body.command.trim());
    return c.json({ output });
  } catch (err) {
    console.error("Command error:", err);
    return c.json({ error: "Failed to execute command" }, 500);
  }
});

// --- Backup routes ---

// List ALL backups across all servers (admin only)
servers.get("/backups/all", requireAuth, requireApproved, requireAdmin, (c) => {
  const backups = backupQueries.listAll.all();
  return c.json(backups);
});

// List backups for a server (server access required)
servers.get("/:id/backups", requireAuth, requireApproved, requireServerAccess(), (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  const backups = backupQueries.list.all(id);
  return c.json(backups);
});

// Create a backup (admin only)
servers.post("/:id/backups", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  try {
    const record = await createBackup(id);
    return c.json(record);
  } catch (err) {
    console.error("Backup error:", err);
    return c.json({ error: (err as Error).message }, 500);
  }
});

// Download a backup (server access required)
servers.get(
  "/:id/backups/:bid/download",
  requireAuth,
  requireApproved,
  requireServerAccess(),
  (c) => {
    const { id, bid } = c.req.param();
    const backup = backupQueries.getById.get(Number(bid));
    if (!backup || backup.server_id !== id) {
      return c.json({ error: "Backup not found" }, 404);
    }

    const filePath = getBackupFilePath(backup);
    if (!existsSync(filePath)) {
      return c.json({ error: "Backup file not found on disk" }, 404);
    }

    const file = Bun.file(filePath);
    return new Response(file.stream(), {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Disposition": `attachment; filename="${backup.filename}"`,
        "Content-Length": String(backup.size_bytes),
      },
    });
  },
);

// Restore a backup (admin only)
servers.post("/:id/backups/:bid/restore", requireAuth, requireApproved, requireAdmin, async (c) => {
  const { id, bid } = c.req.param();
  const server = serverQueries.getById.get(id);
  if (!server) return c.json({ error: "Server not found" }, 404);

  try {
    await restoreBackup(id, Number(bid));
    return c.json({ ok: true, message: "Backup restored" });
  } catch (err) {
    console.error("Restore error:", err);
    return c.json({ error: (err as Error).message }, 400);
  }
});

// Delete a backup (admin only)
servers.delete("/:id/backups/:bid", requireAuth, requireApproved, requireAdmin, (c) => {
  const { id, bid } = c.req.param();
  const backup = backupQueries.getById.get(Number(bid));
  if (!backup || backup.server_id !== id) {
    return c.json({ error: "Backup not found" }, 404);
  }

  try {
    deleteBackupFile(Number(bid));
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

export default servers;
