import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus, type TestEventBus } from "./event-bus.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const discord = vi.hoisted(() => {
  const channel = {
    id: "channel-1",
    name: "test-channel",
    isTextBased: () => true,
    send: vi.fn(async (_text: string) => ({})),
    sendTyping: vi.fn(async () => {}),
    delete: vi.fn(async (_reason?: string) => {}),
  };
  return { channel, instances: [] as any[] };
});

vi.mock("discord.js", async () => {
  const { EventEmitter } = await import("node:events");

  class MockClient extends EventEmitter {
    user = { tag: "test-bot" };
    channels = { fetch: vi.fn(async () => discord.channel) };
    guilds = {
      fetch: vi.fn(async () => ({
        channels: { create: vi.fn(async () => discord.channel) },
      })),
    };
    login = vi.fn(async () => {
      this.emit("ready", this);
      return "token";
    });
    isReady = vi.fn(() => true);
    destroy = vi.fn(async () => {});

    constructor() {
      super();
      discord.instances.push(this);
    }
  }

  return {
    Client: MockClient,
    ChannelType: { GuildText: 0 },
    GatewayIntentBits: {
      Guilds: 1,
      GuildMessages: 2,
      MessageContent: 4,
      DirectMessages: 8,
    },
    Partials: { Channel: 0, Message: 1 },
  };
});

vi.mock("../config.js", async (importOriginal) => ({
  refreshLiveConfig: (await importOriginal<typeof import("../config.js")>()).refreshLiveConfig,
  loadConfig: vi.fn(),
  loadEffectiveConfig: vi.fn(async () => ({
    token: "test-token",
    guildId: "guild-1",
    echo: false,
  })),
  loadChannelBindings: vi.fn(async () => ({})),
  saveChannelBinding: vi.fn(),
  saveConfig: vi.fn(),
  CONFIG_FILE: "/unused/config.json",
  defaultConfigTemplate: "{}",
}));

import registerExtension from "../index.js";
import { loadEffectiveConfig } from "../config.js";

type EventHandler = (event: any, ctx?: any) => Promise<unknown>;

function createHarness() {
  const handlers = new Map<string, EventHandler>();
  const tools = new Map<string, any>();
  let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const pi = {
    events: sharedEventBus,
    on: vi.fn((name: string, handler: EventHandler) => {
      handlers.set(name, handler);
    }),
    registerCommand: vi.fn((_name: string, spec: { handler: typeof commandHandler }) => {
      commandHandler = spec.handler;
    }),
    registerTool: vi.fn((spec: any) => {
      tools.set(spec.name, spec);
    }),
    sendUserMessage: vi.fn(async (_text: string, _options?: unknown) => {}),
  };

  registerExtension(pi as any);

  return {
    pi,
    hasHandler: (name: string) => handlers.has(name),
    tool: (name: string) => {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool was not registered: ${name}`);
      return tool;
    },
    async start(ctx: any) {
      if (!commandHandler) throw new Error("Command was not registered");
      await commandHandler("start", ctx);
    },
    async emit(name: string, event: any = {}, ctx?: any) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`No handler registered for ${name}`);
      await handler(event, ctx);
    },
  };
}

function makeUi() {
  return { notify: vi.fn(), setStatus: vi.fn() };
}

function makeContext(options: { sessionId?: string; interactive?: boolean; kind?: "main" | "sub" } = {}) {
  return {
    cwd: "/test-project",
    ui: makeUi(),
    hasUI: options.interactive ?? true,
    agent: { kind: options.kind ?? "main", id: "Main", name: "main" },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "session-1",
    },
  };
}

function incoming(content: string, authorId = "user-1") {
  return {
    author: { bot: false, id: authorId, username: "tester" },
    member: null,
    channelId: "channel-1",
    content,
    react: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
  };
}

const AUTO_START = { token: "test-token", guildId: "guild-1", autoStart: true };

let sharedEventBus: TestEventBus;

beforeEach(() => {
  sharedEventBus = createEventBus();
  discord.instances.length = 0;
});

afterEach(() => {
  sharedEventBus.clear();
  // Drop queued one-shot config results so a test that did not consume its own
  // cannot change which config a later test connects with.
  vi.mocked(loadEffectiveConfig).mockReset();
  vi.mocked(loadEffectiveConfig).mockResolvedValue({ token: "test-token", guildId: "guild-1", echo: false });
  discord.channel.send.mockReset();
  discord.channel.delete.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("registration", () => {
  it("registers only the discord command", () => {
    const harness = createHarness();
    expect(harness.pi.registerCommand.mock.calls.map(([name]) => name)).toEqual(["discord"]);
  });

  it("registers only the image tool, gated as a write, without intercepting question tools", () => {
    const harness = createHarness();
    expect(harness.pi.registerTool.mock.calls.map(([spec]) => spec.name)).toEqual(["discord_send_image"]);
    expect(harness.tool("discord_send_image").approval).toBe("write");
    expect(harness.hasHandler("tool_call")).toBe(false);
  });
});

describe("session start", () => {
  it("auto-starts an interactive main session when the project opts in", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce(AUTO_START);
    const harness = createHarness();

    await harness.emit("session_start", {}, makeContext());

    expect(discord.instances).toHaveLength(1);
    expect(discord.instances[0].login).toHaveBeenCalledWith("test-token");
    expect(loadEffectiveConfig).toHaveBeenCalledWith("/test-project");
    await harness.emit("session_shutdown");
  });

  it("does not auto-start a headless session", async () => {
    const harness = createHarness();

    await harness.emit("session_start", {}, makeContext({ interactive: false }));

    expect(discord.instances).toHaveLength(0);
    expect(loadEffectiveConfig).not.toHaveBeenCalled();
  });

  it("never connects from a subagent session", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue(AUTO_START);
    const harness = createHarness();
    const ctx = makeContext({ kind: "sub" });

    await harness.emit("session_start", {}, ctx);
    await harness.start(ctx);
    await harness.emit("session_switch", { reason: "new" }, makeContext({ kind: "sub", sessionId: "session-2" }));

    expect(discord.instances).toHaveLength(0);
    expect(loadEffectiveConfig).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Discord Remote connects only from the main session.", "warning");
  });
});

describe("session switch", () => {
  it("closes the old session's channel and auto-starts a fresh one for /new", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue(AUTO_START);
    const harness = createHarness();
    await harness.emit("session_start", {}, makeContext());
    const first = discord.instances[0];

    const next = makeContext({ sessionId: "session-2" });
    await harness.emit("session_switch", { reason: "new", previousSessionFile: "/s1.jsonl" }, next);

    expect(discord.channel.delete).toHaveBeenCalledOnce();
    expect(first.destroy).toHaveBeenCalledOnce();
    expect(first.listenerCount("messageCreate")).toBe(0);
    expect(discord.instances).toHaveLength(2);
    expect(next.ui.setStatus).toHaveBeenCalledWith("pi-discord-remote", expect.stringMatching(/💬 Discord: #test-project-/));

    // Messages reach the session through the new connection only.
    discord.instances[1].emit("messageCreate", incoming("hello again"));
    await vi.waitFor(() => expect(harness.pi.sendUserMessage).toHaveBeenCalledWith(
      "[<@user-1>]: hello again",
      { attribution: "user" },
    ));
    await harness.emit("session_shutdown");
  });

  it("leaves a manually connected session disconnected after switching without autoStart", async () => {
    const harness = createHarness();
    const ctx = makeContext();
    await harness.emit("session_start", {}, ctx);
    await harness.start(ctx);
    const client = discord.instances[0];

    const next = makeContext({ sessionId: "session-2" });
    await harness.emit("session_switch", { reason: "resume", previousSessionFile: "/s1.jsonl" }, next);

    expect(client.destroy).toHaveBeenCalledOnce();
    expect(discord.channel.delete).toHaveBeenCalledOnce();
    expect(discord.instances).toHaveLength(1);
    expect(next.ui.setStatus).toHaveBeenCalledWith("pi-discord-remote", undefined);
  });

  it("never auto-starts a fork", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue(AUTO_START);
    const harness = createHarness();
    await harness.emit("session_start", {}, makeContext());

    await harness.emit("session_switch", { reason: "fork", previousSessionFile: "/s1.jsonl" }, makeContext({ sessionId: "fork-1" }));
    expect(discord.instances).toHaveLength(1);
    expect(discord.instances[0].destroy).toHaveBeenCalledOnce();

    await harness.emit("session_branch", { reason: "fork", previousSessionFile: "/f1.jsonl" }, makeContext({ sessionId: "fork-2" }));
    expect(discord.instances).toHaveLength(1);
  });

  it("keeps the connection when the same session is re-opened", async () => {
    const harness = createHarness();
    const ctx = makeContext();
    await harness.emit("session_start", {}, ctx);
    await harness.start(ctx);
    const client = discord.instances[0];

    await harness.emit("session_switch", { reason: "resume", previousSessionFile: "/s1.jsonl" }, makeContext());
    await harness.emit("session_branch", { reason: "branch", previousSessionFile: "/s1.jsonl" }, makeContext());

    expect(client.destroy).not.toHaveBeenCalled();
    expect(discord.channel.delete).not.toHaveBeenCalled();
    client.emit("messageCreate", incoming("still here"));
    await vi.waitFor(() => expect(harness.pi.sendUserMessage).toHaveBeenCalledWith(
      "[<@user-1>]: still here",
      { attribution: "user" },
    ));
    await harness.emit("session_shutdown");
  });
});

describe("session shutdown", () => {
  it("deletes the channel, destroys the client, and releases only its own bus subscriptions", async () => {
    const sentinel = vi.fn();
    const removeSentinel = sharedEventBus.on("subagents:started", sentinel);
    const harness = createHarness();
    const ctx = makeContext();
    await harness.emit("session_start", {}, ctx);
    await harness.start(ctx);
    const client = discord.instances[0];

    await harness.emit("session_shutdown");

    expect(discord.channel.delete).toHaveBeenCalledOnce();
    expect(client.destroy).toHaveBeenCalledOnce();
    expect(client.listenerCount("messageCreate")).toBe(0);
    sharedEventBus.emit("subagents:started", { id: "agent-1" });
    expect(sentinel).toHaveBeenCalledOnce();
    removeSentinel();
  });
});

describe("live settings", () => {
  it("re-reads display names and the allow-list on /discord start while connected", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({
      token: "test-token",
      guildId: "guild-1",
      displayNames: { "user-1": null },
    });
    const harness = createHarness();
    const ctx = makeContext();
    await harness.emit("session_start", {}, ctx);
    await harness.start(ctx);
    const client = discord.instances[0];

    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({
      token: "different-token",
      guildId: "different-guild",
      displayNames: { "user-1": "Arnab" },
    });
    await harness.start(ctx);

    expect(discord.instances).toHaveLength(1);
    expect(client.destroy).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Already connected to Discord; live settings re-read from config.", "info");
    client.emit("messageCreate", incoming("after edit"));
    await vi.waitFor(() => expect(harness.pi.sendUserMessage).toHaveBeenCalledWith(
      "[Arnab (<@user-1>)]: after edit",
      { attribution: "user" },
    ));
    await harness.emit("session_shutdown");
  });
});

describe("prompt attribution", () => {
  it("includes Discord mention tokens unless the user is configured with null", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({
      token: "test-token",
      guildId: "guild-1",
      displayNames: {
        "assigned-user": "Assigned Name",
        "default-user": null,
      },
    });
    const harness = createHarness();
    await harness.start(makeContext());
    const client = discord.instances[discord.instances.length - 1];
    const messageHandler = client.listeners("messageCreate")[0];

    const send = async (
      id: string,
      username: string,
      content: string,
      names: { member?: string; global?: string } = {},
    ) => {
      const previousCalls = harness.pi.sendUserMessage.mock.calls.length;
      await messageHandler({
        author: { bot: false, id, username, displayName: names.global },
        member: names.member === undefined ? null : { displayName: names.member },
        channelId: "channel-1",
        content,
        react: vi.fn(async () => {}),
        reply: vi.fn(async () => {}),
      });
      await vi.waitFor(() => expect(harness.pi.sendUserMessage.mock.calls.length).toBe(previousCalls + 1));
    };

    await send("assigned-user", "assigned_handle", "assigned", {
      member: "Server Nickname",
      global: "Global Name",
    });
    await send("nickname-user", "server_handle", "nickname", { member: "Server Nickname" });
    await send("global-user", "global_handle", "global", { global: "Global Name" });
    await send("username-user", "handle_only", "username");
    await send("default-user", "default_handle", "no attribution", {
      member: "Server Nickname",
      global: "Global Name",
    });

    expect(harness.pi.sendUserMessage.mock.calls.map(([text]) => text)).toEqual([
      "[Assigned Name (<@assigned-user>)]: assigned",
      "[Server Nickname (<@nickname-user>)]: nickname",
      "[Global Name (<@global-user>)]: global",
      "[<@username-user>]: username",
      "no attribution",
    ]);
    // Text a person typed in Discord is user input, not agent output.
    expect(harness.pi.sendUserMessage.mock.calls.every(([, options]) =>
      (options as { attribution?: string }).attribution === "user")).toBe(true);

    await harness.emit("session_shutdown");
  });
});

describe("Discord image TUI metadata", () => {
  async function startImageHarness(interactive = true) {
    const harness = createHarness();
    const ctx = makeContext({ interactive });
    await harness.start(ctx);
    ctx.ui.notify.mockClear();
    const fetchMock = vi.fn(async (_url: any, _init?: any) => ({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const client = discord.instances[discord.instances.length - 1];
    return { harness, ctx, fetchMock, client };
  }

  it("shows full local path and detected attachment metadata without changing the model result", async () => {
    const directory = await mkdtemp(join(tmpdir(), "pi-discord-image-"));
    const filePath = join(directory, "photo.jpg");
    await writeFile(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0xff, 0xd9]));
    const { harness, ctx, fetchMock } = await startImageHarness();
    try {
      const result = await harness.tool("discord_send_image").execute("image", {
        path: filePath,
        channelId: "channel-1",
      }, undefined, undefined, ctx);
      expect(result.content).toEqual([{ type: "text", text: "Image sent to Discord (path)." }]);
      const notification = ctx.ui.notify.mock.calls.map(([text]) => text).join("\n");
      expect(notification).toContain("🖼 Image sent to Discord");
      expect(notification).toContain(`Source: ${filePath}`);
      expect(notification).toContain("Attachment: photo.jpg · image/jpeg · 8 B");
      expect(notification).toContain("Destination: #test-channel");
      const request = fetchMock.mock.calls[0]?.[1] as any;
      const upload = (request.body as FormData).get("files[0]") as Blob;
      expect(upload.type).toBe("image/jpeg");
    } finally {
      await harness.emit("session_shutdown");
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("shows the complete URL locally while keeping it out of the model result", async () => {
    const { harness, ctx } = await startImageHarness();
    const url = "https://example.com/image.png?width=256&signature=test-value";
    try {
      const result = await harness.tool("discord_send_image").execute("image", {
        url,
        channelId: "channel-1",
      }, undefined, undefined, ctx);
      expect(result.content).toEqual([{ type: "text", text: "Image sent to Discord (url)." }]);
      expect(result.content[0].text).not.toContain(url);
      const notification = ctx.ui.notify.mock.calls.map(([text]) => text).join("\n");
      expect(notification).toContain("🖼 Image URL posted to Discord");
      expect(notification).toContain(`Source: ${url}`);
      expect(notification).not.toContain("Attachment:");
    } finally {
      await harness.emit("session_shutdown");
    }
  });

  it("summarizes inline data without displaying its base64 payload", async () => {
    const { harness, ctx } = await startImageHarness();
    const base64 = Buffer.from([1, 2, 3, 4]).toString("base64");
    try {
      await harness.tool("discord_send_image").execute("image", {
        base64,
        mediaType: "image/webp",
        filename: "raw.webp",
        channelId: "channel-1",
      }, undefined, undefined, ctx);
      const notification = ctx.ui.notify.mock.calls.map(([text]) => text).join("\n");
      expect(notification).toContain("Source: inline image data");
      expect(notification).toContain("Attachment: raw.webp · image/webp · 4 B");
      expect(notification).not.toContain(base64);
    } finally {
      await harness.emit("session_shutdown");
    }
  });

  it("reports real disconnection locally without attempting a send", async () => {
    const { harness, ctx, fetchMock, client } = await startImageHarness();
    client.isReady.mockReturnValue(false);
    try {
      const result = await harness.tool("discord_send_image").execute("image", {
        path: "/tmp/not-read.png",
        channelId: "channel-1",
      }, undefined, undefined, ctx);
      expect(result.content[0].text).toContain("discord_not_connected");
      expect(ctx.ui.notify).toHaveBeenCalledWith("⚠ Failed to send image to Discord: discord_not_connected", "error");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await harness.emit("session_shutdown");
    }
  });

  it("does not emit UI notifications in a headless context", async () => {
    const { harness, ctx } = await startImageHarness(false);
    try {
      await harness.tool("discord_send_image").execute("image", {
        url: "https://example.com/image.png",
        channelId: "channel-1",
      }, undefined, undefined, ctx);
      expect(ctx.ui.notify).not.toHaveBeenCalled();
    } finally {
      await harness.emit("session_shutdown");
    }
  });
});

describe("activity subscriptions", () => {
  it("reports background jobs and watches through the shared event bus", async () => {
    const jobs = [{ id: "job-1", name: "Long job", status: "running" }];
    sharedEventBus.on("pi-background-jobs:request:v1", (request: any) => {
      sharedEventBus.emit("pi-background-jobs:response:v1", {
        schema_version: "pi-background-jobs.extension-response.v1",
        request_id: request.request_id,
        operation: "status",
        ok: true,
        result: { tasks: jobs },
      });
    });
    sharedEventBus.on("pi-watch:request:v1", (request: any) => {
      sharedEventBus.emit("pi-watch:response:v1", {
        schema_version: "pi-watch.extension-response.v1",
        request_id: request.request_id,
        operation: "status",
        ok: true,
        result: { watches: [{ id: "watch-1", name: "Long watch", mode: "poll", status: "running", every_seconds: 60 }] },
      });
    });
    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({ token: "test-token", guildId: "guild-1", echo: true });
    const harness = createHarness();
    await harness.start(makeContext());

    discord.channel.send.mockClear();
    await harness.emit("agent_start");
    await harness.emit("agent_end", { messages: [] });
    await vi.waitFor(() => {
      const texts = discord.channel.send.mock.calls.map(([text]) => text as string);
      const running = texts.find((text) => text.startsWith("Running -"));
      expect(running, JSON.stringify(texts)).toBeDefined();
      expect(running).toContain("🧵 (New) Long job");
      expect(running).toContain("👀 (New) Long watch");
    });

    sharedEventBus.emit("pi-background-tasks:terminal:v1", {
      schema_version: "pi-background-tasks.extension-terminal.v1",
      task: { id: "job-1", name: "Long job", status: "completed" },
    });
    await vi.waitFor(() => expect(discord.channel.send).toHaveBeenCalledWith("✅ Finished: Long job"));
    await harness.emit("session_shutdown");
  });
});
