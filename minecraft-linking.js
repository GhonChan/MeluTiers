
import crypto from "node:crypto";
import {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags
} from "discord.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IGN_RE = /^[A-Za-z0-9_]{1,16}$/;
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function supabaseConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase environment variables are missing.");
  return { url: url.replace(/\/$/, ""), key };
}

async function supabase(path, options = {}) {
  const { url, key } = supabaseConfig();
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      Prefer: options.prefer || "return=representation",
      ...options.headers
    }
  });

  const body = await response.text();
  if (!response.ok) {
    throw new Error(`Supabase ${response.status}: ${body}`);
  }
  return body ? JSON.parse(body) : null;
}

function safeKeyMatch(received) {
  const expected = process.env.MINECRAFT_SERVER_KEY || "";
  if (!expected || !received) return false;

  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function makeCode() {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
  }
  return code;
}

export function registerMinecraftRoutes(app, { loadData }) {
  const recentRequests = new Map();

  function authenticate(req, res, next) {
    if (!safeKeyMatch(req.get("X-MeluTiers-Server-Key"))) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  }

  app.post("/api/minecraft/link-code", authenticate, async (req, res) => {
    try {
      const uuid = String(req.body?.uuid || "").toLowerCase();
      const username = String(req.body?.username || "");

      if (!UUID_RE.test(uuid) || !IGN_RE.test(username)) {
        return res.status(400).json({ error: "Invalid UUID or Minecraft username." });
      }

      const last = recentRequests.get(uuid) || 0;
      if (Date.now() - last < 10000) {
        return res.status(429).json({ error: "Please wait before requesting another code." });
      }
      recentRequests.set(uuid, Date.now());

      let code;
      let inserted = false;

      for (let attempt = 0; attempt < 5 && !inserted; attempt++) {
        code = makeCode();
        try {
          await supabase("minecraft_link_codes", {
            method: "POST",
            body: JSON.stringify({
              code,
              minecraft_uuid: uuid,
              minecraft_username: username,
              expires_at: new Date(Date.now() + 180000).toISOString()
            })
          });
          inserted = true;
        } catch (error) {
          if (!String(error.message).includes("23505")) throw error;
        }
      }

      if (!inserted) throw new Error("Could not create a unique link code.");

      res.json({ success: true, code, expiresInSeconds: 180 });
    } catch (error) {
      console.error("[Minecraft link-code]", error.message);
      res.status(500).json({ error: "Could not create link code." });
    }
  });

  app.get("/api/minecraft/player/:uuid", authenticate, async (req, res) => {
    try {
      const uuid = String(req.params.uuid || "").toLowerCase();
      if (!UUID_RE.test(uuid)) {
        return res.status(400).json({ error: "Invalid UUID." });
      }

      const links = await supabase(
        `minecraft_links?minecraft_uuid=eq.${encodeURIComponent(uuid)}&select=discord_id,minecraft_username`
      );

      if (!links?.length) {
        return res.status(404).json({ linked: false, error: "Account not linked." });
      }

      const data = await loadData(false);
      const player = data.players.find(p => p.id === links[0].discord_id);

      if (!player) {
        return res.status(404).json({ linked: true, error: "Discord player has no tier data." });
      }

      res.json({
        linked: true,
        uuid,
        minecraftUsername: links[0].minecraft_username,
        discordId: player.id,
        discordUsername: player.username,
        displayName: player.displayName,
        tiers: player.tiers,
        overall: player.overall
      });
    } catch (error) {
      console.error("[Minecraft player]", error.message);
      res.status(500).json({ error: "Could not load Minecraft player data." });
    }
  });

  app.delete("/api/minecraft/link/:uuid", authenticate, async (req, res) => {
    try {
      const uuid = String(req.params.uuid || "").toLowerCase();
      if (!UUID_RE.test(uuid)) {
        return res.status(400).json({ error: "Invalid UUID." });
      }

      const deleted = await supabase(
        `minecraft_links?minecraft_uuid=eq.${encodeURIComponent(uuid)}`,
        { method: "DELETE" }
      );

      res.json({ success: true, deleted: Boolean(deleted?.length) });
    } catch (error) {
      console.error("[Minecraft unlink]", error.message);
      res.status(500).json({ error: "Could not unlink account." });
    }
  });
}

export async function startMinecraftDiscordBot() {
  const token = process.env.DISCORD_BOT_TOKEN;
  const applicationId = process.env.DISCORD_APPLICATION_ID;
  const guildId = process.env.DISCORD_GUILD_ID;

  if (!token || !applicationId || !guildId) {
    console.warn("[Minecraft linking] Discord bot linking is disabled: missing DISCORD_BOT_TOKEN, DISCORD_APPLICATION_ID or DISCORD_GUILD_ID.");
    return;
  }

  const command = new SlashCommandBuilder()
    .setName("minecraft-link")
    .setDescription("MinecraftアカウントをMeluTiersに連携");

  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(
    Routes.applicationGuildCommands(applicationId, guildId),
    { body: [command.toJSON()] }
  );

  const client = new Client({
    intents: [GatewayIntentBits.Guilds]
  });

  client.on("interactionCreate", async interaction => {
    try {
      if (interaction.isChatInputCommand() && interaction.commandName === "minecraft-link") {
        const button = new ButtonBuilder()
          .setCustomId("mc_link_start")
          .setLabel("Minecraftアカウントを連携")
          .setStyle(ButtonStyle.Primary);

        await interaction.reply({
          content: "Minecraftサーバー内で `/melutiers link` を実行し、表示された6文字のコードを用意してください。",
          components: [new ActionRowBuilder().addComponents(button)],
          flags: MessageFlags.Ephemeral
        });
        return;
      }

      if (interaction.isButton() && interaction.customId === "mc_link_start") {
        const modal = new ModalBuilder()
          .setCustomId("mc_link_modal")
          .setTitle("Minecraftアカウント連携");

        const input = new TextInputBuilder()
          .setCustomId("link_code")
          .setLabel("Minecraftサーバーで表示された6文字のコード")
          .setPlaceholder("例: A7K2MP")
          .setMinLength(6)
          .setMaxLength(6)
          .setRequired(true)
          .setStyle(TextInputStyle.Short);

        modal.addComponents(new ActionRowBuilder().addComponents(input));
        await interaction.showModal(modal);
        return;
      }

      if (interaction.isModalSubmit() && interaction.customId === "mc_link_modal") {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const code = interaction.fields.getTextInputValue("link_code").trim().toUpperCase();

        if (!/^[A-Z0-9]{6}$/.test(code)) {
          await interaction.editReply("コードの形式が正しくありません。");
          return;
        }

        const result = await supabase("rpc/redeem_minecraft_link_code", {
          method: "POST",
          body: JSON.stringify({
            p_code: code,
            p_discord_id: interaction.user.id
          })
        });

        if (result?.success) {
          await interaction.editReply(
            `連携成功！\nMinecraft: **${result.minecraft_username}**\nこのDiscordアカウントとの連携が完了しました。`
          );
        } else if (result?.reason === "already_linked") {
          await interaction.editReply("このDiscordアカウント、またはMinecraftアカウントは既に別のアカウントと連携されています。");
        } else {
          await interaction.editReply("コードが無効か、有効期限（3分）が切れています。Minecraftでコードを再発行してください。");
        }
      }
    } catch (error) {
      console.error("[Minecraft Discord bot]", error.message);
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply("処理中にエラーが発生しました。時間をおいて再度お試しください。").catch(() => {});
      } else {
        await interaction.reply({
          content: "処理中にエラーが発生しました。",
          flags: MessageFlags.Ephemeral
        }).catch(() => {});
      }
    }
  });

  await client.login(token);
  console.log("[Minecraft linking] Discord bot is online.");
}
