"use strict";

/**
 * Minimal Discord REST client.
 *
 * The dashboard used to run a discord.js gateway Client inside the Express
 * process. On a serverless host (Vercel) there is no long-lived process, so the
 * gateway cannot stay connected. This client covers the small part of the
 * discord.js surface that server.js uses (guilds / members / roles / forum
 * threads / messages / DMs) on top of the plain REST API, so the routes keep
 * working without a gateway.
 */

const DISCORD_API_BASE = "https://discord.com/api/v10";
const MEMBER_CACHE_TTL_MS = 60 * 1000;
const USER_CACHE_TTL_MS = 5 * 60 * 1000;
const GUILD_CACHE_TTL_MS = 5 * 60 * 1000;

const TEXT_BASED_TYPES = new Set([0, 5, 10, 11, 12, 15, 16]);
const FORUM_TYPES = new Set([15, 16]);

function avatarUrl(user, size = 64) {
  if (!user || !user.id) return null;
  if (user.avatar) {
    const ext = String(user.avatar).startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}?size=${size}`;
  }
  const index = user.discriminator && user.discriminator !== "0"
    ? Number(user.discriminator) % 5
    : Number(BigInt(user.id) >> 22n) % 6;
  return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Map with the two discord.js Collection helpers server.js relies on. */
class Collection extends Map {
  filter(predicate) {
    const out = new Collection();
    for (const [key, value] of this) {
      if (predicate(value, key, this)) out.set(key, value);
    }
    return out;
  }

  map(fn) {
    const out = [];
    for (const [key, value] of this) out.push(fn(value, key, this));
    return out;
  }

  first() {
    return this.values().next().value;
  }
}

class DiscordRestClient {
  constructor({ token = process.env.BOT_TOKEN, guildId = process.env.GUILD_ID || "", fetchImpl = fetch, apiBase = DISCORD_API_BASE } = {}) {
    this.token = String(token || "").trim();
    this.guildId = String(guildId || "").trim();
    this.fetchImpl = fetchImpl;
    this.apiBase = apiBase;
    this._botUser = null;
    this._botUserFetchedAt = 0;
    this._guildCount = null;
    this._guildCache = new Map();
    this._channelCache = new Map();
  }

  /* ---------------- transport ---------------- */

  async request(method, path, body) {
    if (!this.token) throw new Error("BOT_TOKEN is not configured");
    const url = `${this.apiBase}${path}`;
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bot ${this.token}`,
          "Content-Type": "application/json",
          "User-Agent": "DiscordBot (https://admin.knockdog.net, 1.0)",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status === 429) {
        let waitMs = 1000;
        try {
          const payload = await response.json();
          waitMs = Math.min(10000, Math.max(300, Math.ceil(Number(payload?.retry_after || 1) * 1000)));
        } catch (_) {
          waitMs = 1000;
        }
        await sleep(waitMs);
        continue;
      }
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const error = new Error(`Discord API ${method} ${path} failed: ${response.status} ${text.slice(0, 200)}`.trim());
        error.status = response.status;
        lastError = error;
        // 4xx other than rate limit will not get better by retrying.
        if (response.status >= 400 && response.status < 500) throw error;
        continue;
      }
      if (response.status === 204) return null;
      return response.json();
    }
    throw lastError || new Error(`Discord API ${method} ${path} failed`);
  }

  /* ---------------- client surface ---------------- */

  isReady() {
    return Boolean(this.token);
  }

  get user() {
    return this._botUser;
  }

  async init() {
    if (!this.token) return null;
    try {
      await this.fetchBotUser();
    } catch (err) {
      console.error("Discord REST init failed:", err.message);
    }
    return this._botUser;
  }

  // discord.js compat: login used to open a gateway connection.
  async login() {
    return this.init();
  }

  async fetchBotUser({ force = false } = {}) {
    if (!this.token) return null;
    if (!force && this._botUser && Date.now() - this._botUserFetchedAt < USER_CACHE_TTL_MS) {
      return this._botUser;
    }
    const data = await this.request("GET", "/users/@me");
    this._botUser = this.wrapUser(data);
    this._botUserFetchedAt = Date.now();
    return this._botUser;
  }

  async getStatus() {
    if (!this.token) {
      return { botConnected: false, botUser: null, guilds: 0 };
    }
    try {
      const user = await this.fetchBotUser({ force: true });
      if (this._guildCount === null) {
        const guilds = await this.request("GET", "/users/@me/guilds");
        this._guildCount = Array.isArray(guilds) ? guilds.length : 0;
      }
      return { botConnected: true, botUser: user.tag, guilds: this._guildCount };
    } catch (err) {
      console.warn("Discord status check failed:", err.message);
      return { botConnected: false, botUser: null, guilds: 0 };
    }
  }

  get guilds() {
    const self = this;
    return {
      get cache() {
        const map = new Collection();
        for (const entry of self._guildCache.values()) map.set(entry.guild.id, entry.guild);
        return map;
      },
      async fetch(id) {
        return self.fetchGuild(id);
      },
    };
  }

  get channels() {
    const self = this;
    return {
      async fetch(id) {
        return self.fetchChannel(id);
      },
    };
  }

  get users() {
    const self = this;
    return {
      async fetch(id) {
        return self.fetchUser(id);
      },
    };
  }

  /* ---------------- guilds & members ---------------- */

  async fetchGuild(id) {
    const guildId = String(id || this.guildId || "").trim();
    if (!guildId) {
      // Without GUILD_ID fall back to the first guild the bot is in.
      const guilds = await this.request("GET", "/users/@me/guilds");
      const first = Array.isArray(guilds) ? guilds[0] : null;
      if (!first) throw new Error("Bot is not in any guild");
      return this.fetchGuild(first.id);
    }
    const cached = this._guildCache.get(guildId);
    if (cached && Date.now() - cached.fetchedAt < GUILD_CACHE_TTL_MS) return cached.guild;

    const data = await this.request("GET", `/guilds/${guildId}`);
    const guild = this.wrapGuild(data);
    this._guildCache.set(guildId, { guild, fetchedAt: Date.now() });
    return guild;
  }

  wrapGuild(data) {
    const self = this;
    const memberState = { members: new Collection(), fetchedAt: 0 };
    return {
      id: data.id,
      name: data.name,
      icon: data.icon || null,
      roles: {
        cache: new Collection((data.roles || []).map((role) => [role.id, { id: role.id, name: role.name }])),
      },
      members: {
        get cache() {
          return memberState.members;
        },
        async fetch() {
          if (memberState.members.size && Date.now() - memberState.fetchedAt < MEMBER_CACHE_TTL_MS) {
            return memberState.members;
          }
          const members = await self.fetchAllMembers(data.id);
          memberState.members = members;
          memberState.fetchedAt = Date.now();
          return members;
        },
      },
    };
  }

  async fetchAllMembers(guildId) {
    const members = new Collection();
    let after = null;
    for (let page = 0; page < 10; page += 1) {
      const query = `?limit=1000${after ? `&after=${after}` : ""}`;
      const rows = await this.request("GET", `/guilds/${guildId}/members${query}`);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows) {
        const member = this.wrapMember(row);
        members.set(member.id, member);
      }
      if (rows.length < 1000) break;
      after = rows[rows.length - 1].user?.id;
      if (!after) break;
    }
    return members;
  }

  wrapMember(row) {
    return {
      id: row.user?.id,
      displayName: row.nick || row.user?.global_name || row.user?.username || "",
      user: this.wrapUser(row.user, { dm: true }),
      roles: {
        cache: new Collection((row.roles || []).map((roleId) => [roleId, { id: roleId }])),
      },
    };
  }

  wrapUser(user, { dm = true } = {}) {
    if (!user) return null;
    const self = this;
    const wrapped = {
      id: user.id,
      username: user.username,
      globalName: user.global_name || null,
      bot: Boolean(user.bot),
      tag: user.discriminator && user.discriminator !== "0"
        ? `${user.username}#${user.discriminator}`
        : user.username,
      displayAvatarURL({ size = 64 } = {}) {
        return avatarUrl(user, size);
      },
    };
    if (dm) {
      wrapped.send = async (content) => self.sendDirectMessage(user.id, content);
    }
    return wrapped;
  }

  async fetchUser(id) {
    const data = await this.request("GET", `/users/${String(id)}`);
    return this.wrapUser(data, { dm: true });
  }

  async sendDirectMessage(userId, content) {
    const dm = await this.request("POST", "/users/@me/channels", { recipient_id: String(userId) });
    return this.request("POST", `/channels/${dm.id}/messages`, { content });
  }

  /* ---------------- channels & threads ---------------- */

  async fetchChannel(id) {
    const channelId = String(id || "").trim();
    if (!channelId) throw new Error("channel id is required");
    const cached = this._channelCache.get(channelId);
    if (cached) return cached;
    const data = await this.request("GET", `/channels/${channelId}`);
    const channel = this.wrapChannel(data);
    this._channelCache.set(channelId, channel);
    return channel;
  }

  wrapChannel(data) {
    const self = this;
    const guildId = data.guild_id || this.guildId;
    const channel = {
      id: data.id,
      name: data.name,
      type: data.type,
      parentId: data.parent_id || null,
      isTextBased() {
        return TEXT_BASED_TYPES.has(data.type);
      },
      isForum() {
        return FORUM_TYPES.has(data.type);
      },
      async send(content) {
        return self.request("POST", `/channels/${data.id}/messages`, { content });
      },
      messages: {
        async fetch({ limit = 1 } = {}) {
          return self.fetchMessages(data.id, limit);
        },
      },
      threads: {
        async fetchActive({ limit = 100 } = {}) {
          const result = await self.request("GET", `/guilds/${guildId}/threads/active`);
          const rows = (result?.threads || [])
            .filter((thread) => thread.parent_id === data.id)
            .slice(0, limit)
            .map((thread) => self.wrapThread(thread));
          return { threads: new Map(rows.map((thread) => [thread.id, thread])) };
        },
        async fetchArchived({ limit = 100, before } = {}) {
          const query = `?limit=${Math.min(100, Math.max(1, limit))}${before ? `&before=${before}` : ""}`;
          const result = await self.request("GET", `/channels/${data.id}/threads/archived/public${query}`);
          const rows = (result?.threads || []).map((thread) => self.wrapThread(thread));
          return { threads: new Map(rows.map((thread) => [thread.id, thread])) };
        },
        async create({ name, message }) {
          const payload = { name, message };
          const thread = await self.request("POST", `/channels/${data.id}/threads`, payload);
          return self.wrapThread(thread);
        },
      },
    };
    return channel;
  }

  wrapThread(data) {
    const self = this;
    return {
      id: data.id,
      name: data.name,
      ownerId: data.owner_id || null,
      parentId: data.parent_id || null,
      type: data.type,
      messages: {
        async fetch({ limit = 1 } = {}) {
          return self.fetchMessages(data.id, limit);
        },
      },
      async send(content) {
        return self.request("POST", `/channels/${data.id}/messages`, { content });
      },
    };
  }

  async fetchMessages(channelId, limit = 1) {
    const rows = await this.request("GET", `/channels/${channelId}/messages?limit=${Math.max(1, limit)}`);
    const list = Array.isArray(rows) ? rows : [];
    const map = new Map(list.map((row) => [row.id, { id: row.id, content: row.content || "", author: row.author }]));
    map.first = () => (list[0] ? map.get(list[0].id) : undefined);
    return map;
  }
}

function createDiscordRestClient(options = {}) {
  return new DiscordRestClient(options);
}

module.exports = { createDiscordRestClient, DiscordRestClient, Collection, avatarUrl };
