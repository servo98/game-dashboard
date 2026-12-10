import { type ChatInputCommandInteraction, EmbedBuilder, SlashCommandBuilder } from "discord.js";

type ServerInfo = {
  id: string;
  name: string;
  game_type: string;
  port: number;
  status: "running" | "stopped" | "missing";
};

type PanelSettings = {
  host_domain: string;
};

export const data = new SlashCommandBuilder()
  .setName("ip")
  .setDescription("Show the connect address of every running game server");

/** Tipos cuyo cliente es el propio juego (Minecraft, Valheim): la dirección va sin esquema. */
const GAME_CLIENT_TYPES = new Set(["sandbox", "survival"]);

export function connectAddress(gameType: string, port: number, domain: string): string {
  if (gameType === "sandbox" && port === 25565) {
    return `mc.${domain}`;
  }
  // Todo lo que se abre en el navegador va con https://, sin excepción (igual que el dashboard).
  if (!GAME_CLIENT_TYPES.has(gameType)) return `https://${domain}:${port}`;
  return `${domain}:${port}`;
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
            `\`\`\`\n${connectAddress(server.game_type, server.port, settings.host_domain)}\n\`\`\``,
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
