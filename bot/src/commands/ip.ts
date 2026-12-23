import { type ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from "discord.js";

type ServerInfo = {
  id: string;
  name: string;
  game_type: string;
  port: number;
  status: "running" | "stopped" | "missing";
  /** Qué habla su puerto mientras corre; null si no es algo que se abra en el navegador. */
  web_scheme?: "https" | "http" | null;
};

type PanelSettings = {
  host_domain: string;
};

export const data = new SlashCommandBuilder()
  .setName("ip")
  .setDescription("Show the connect address of every running game server");

/**
 * Subdominios por puerto, igual que en el dashboard (utils/format.ts). `web`
 * marca los que nginx sirve por HTTPS; `mc` es solo un nombre para el cliente.
 */
const SUBDOMAIN_MAP: Record<string, { sub: string; web: boolean }> = {
  "25565": { sub: "mc", web: false },
  "30000": { sub: "rolcito", web: true },
  "8080": { sub: "desglosador3000", web: true },
  "8790": { sub: "outwave", web: true },
};

/**
 * Dirección para entrar a un servidor. Fuera de los subdominios, el esquema es
 * el que el backend vio contestar en el puerto: no se supone https, porque una
 * app que sirve HTTP plano daba error de SSL al abrirla.
 */
export function connectAddress(
  port: number,
  domain: string,
  webScheme?: "https" | "http" | null,
): string {
  const mapped = SUBDOMAIN_MAP[String(port)];
  if (mapped) {
    const address = `${mapped.sub}.${domain}`;
    return mapped.web ? `https://${address}` : address;
  }
  const address = `${domain}:${port}`;
  return webScheme ? `${webScheme}://${address}` : address;
}

export async function execute(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply();

  try {
    const [serversRes, settingsRes] = await Promise.all([
      fetch(`${process.env.BACKEND_URL}/api/servers`, {
        headers: { "X-Bot-Api-Key": process.env.BOT_API_KEY! },
      }),
      fetch(`${process.env.BACKEND_URL}/api/settings`, {
        headers: { "X-Bot-Api-Key": process.env.BOT_API_KEY! },
      }),
    ]);

    if (!serversRes.ok) {
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(0xff4444)
            .setTitle("Error")
            .setDescription("Failed to fetch server info."),
        ],
      });
      return;
    }

    const servers = (await serversRes.json()) as ServerInfo[];
    // Pueden correr varios a la vez: se listan todos, no solo el primero.
    const running = servers.filter((s) => s.status === "running");

    if (running.length === 0) {
      await interaction.editReply({
        embeds: [
          new EmbedBuilder()
            .setColor(0x6b7280)
            .setTitle("No server running")
            .setDescription("There is no game server active right now."),
        ],
      });
      return;
    }

    const settings = settingsRes.ok
      ? ((await settingsRes.json()) as PanelSettings)
      : { host_domain: "aypapol.com" };

    await interaction.editReply({
      embeds: running.slice(0, 10).map((server) =>
        new EmbedBuilder()
          .setColor(0x22c55e)
          .setTitle(server.name)
          .setDescription(
            `\`\`\`\n${connectAddress(server.port, settings.host_domain, server.web_scheme)}\n\`\`\``,
          )
          .setFooter({ text: `Port ${server.port}` }),
      ),
    });
  } catch {
    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setColor(0xff4444)
          .setTitle("Error")
          .setDescription("Could not reach the backend. Is it running?"),
      ],
    });
  }
}
