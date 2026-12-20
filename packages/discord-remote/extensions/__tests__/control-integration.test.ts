import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEventBus, type TestEventBus } from "./event-bus.js";

const discord = vi.hoisted(() => {
  const channel = {
    id: "channel-1",
    name: "test-channel",
    isTextBased: () => true,
    send: vi.fn(async (_text: string) => ({})),
    sendTyping: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  };
  return { channel, instances: [] as any[], sent: [] as string[], loginGate: null as Promise<void> | null };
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
      if (discord.loginGate) await discord.loginGate;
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

function createHarness(extension: typeof registerExtension = registerExtension) {
  const handlers = new Map<string, EventHandler>();
  const commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  let thinking = "medium";
  const pi = {
    events: sharedEventBus,
    on: vi.fn((name: string, handler: EventHandler) => { handlers.set(name, handler); }),
    registerCommand: vi.fn((name: string, spec: { handler: (args: string, ctx: any) => Promise<void> }) => {
      commands.set(name, spec.handler);
    }),
    registerTool: vi.fn(),
    sendUserMessage: vi.fn(async (_text: string, _options?: unknown) => {}),
    getThinkingLevel: vi.fn(() => thinking),
    setThinkingLevel: vi.fn((level: string) => { thinking = level; }),
    setModel: vi.fn(async () => true),
  };
  extension(pi as any);
  return {
    pi,
    async command(name: string, args: string, ctx: any) {
      const handler = commands.get(name);
      if (!handler) throw new Error(`No command ${name}`);
      await handler(args, ctx);
    },
    async emit(name: string, event: any = {}, ctx?: any) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`No handler registered for ${name}`);
      await handler(event, ctx);
    },
  };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  const models = [
    { provider: "anthropic", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { provider: "anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  ];
  return {
    cwd: "/test-project",
    ui: { notify: vi.fn(), setStatus: vi.fn() },
    hasUI: true,
    agent: { kind: "main", id: "Main", name: "main" },
    model: models[0],
    modelRegistry: {
      getAvailable: () => models,
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    },
    abort: vi.fn(),
    sessionManager: {
      getSessionId: () => "session-1",
      getSessionFile: () => "/test-project/session.jsonl",
      getHeader: () => ({}),
    },
    ...overrides,
  };
}

function incoming(content: string, authorId = "user-1") {
  return {
    author: { bot: false, id: authorId, username: "tester" },
    member: null,
    channelId: "channel-1",
    content,
    react: vi.fn(async () => {}),
    reply: vi.fn(async (_payload: unknown) => {}),
  };
}

async function connect(harness: ReturnType<typeof createHarness>, ctx = makeCtx()) {
  await harness.emit("session_start", {}, ctx);
  await harness.command("discord", "start", ctx);
  const client = discord.instances[discord.instances.length - 1];
  return { client, ctx };
}

/** Emits through the gateway; the dispatcher handles messages asynchronously, so wait for the reply. */
async function send(client: any, content: string, authorId?: string, expectReply = true) {
  const message = incoming(content, authorId);
  client.emit("messageCreate", message);
  if (expectReply) await vi.waitFor(() => expect(message.reply).toHaveBeenCalled());
  return message;
}

function replyText(message: ReturnType<typeof incoming>): string {
  const payload = message.reply.mock.calls[0]?.[0] as { content: string } | string | undefined;
  return typeof payload === "string" ? payload : (payload?.content ?? "");
}

let sharedEventBus: TestEventBus;

beforeEach(() => {
  sharedEventBus = createEventBus();
  discord.sent.length = 0;
  discord.instances.length = 0;
  discord.loginGate = null;
});

afterEach(() => {
  sharedEventBus.clear();
  vi.mocked(loadEffectiveConfig).mockClear();
  vi.restoreAllMocks();
});

describe("Discord control messages", () => {
  it("answers !status and !help in Discord without involving the model", async () => {
    const harness = createHarness();
    const { client } = await connect(harness);
    const status = await send(client, "!status");
    expect(replyText(status)).toContain("anthropic/claude-sonnet-5-5");
    expect(replyText(status)).toContain("**State:** idle");
    const help = await send(client, "!help");
    expect(replyText(help)).toContain("!model");
    expect(harness.pi.sendUserMessage).not.toHaveBeenCalled();
    expect(status.react).not.toHaveBeenCalled();
  });

  it("rejects unmatched ! messages and still forwards ordinary prompts", async () => {
    const harness = createHarness();
    const { client } = await connect(harness);
    const unknown = await send(client, "!nonsense do the thing");
    expect(replyText(unknown)).toMatch(/Unknown command/);
    expect(harness.pi.sendUserMessage).not.toHaveBeenCalled();
    await send(client, "hello there", undefined, false);
    await vi.waitFor(() =>
      expect(harness.pi.sendUserMessage).toHaveBeenCalledWith("[<@user-1>]: hello there", { attribution: "user" }),
    );
  });

  it("reports a prompt OMP refuses back to its sender and keeps handling messages", async () => {
    const harness = createHarness();
    const { client } = await connect(harness);
    harness.pi.sendUserMessage.mockRejectedValueOnce(new Error("Prompt dropped: cost cap reached"));
    const refused = await send(client, "spend more");
    expect(replyText(refused)).toBe("❌ Not delivered to the agent:\n```\nPrompt dropped: cost cap reached\n```");
    await send(client, "try again", undefined, false);
    await vi.waitFor(() => expect(harness.pi.sendUserMessage).toHaveBeenCalledTimes(2));
  });

  it("sets model and thinking through the session APIs", async () => {
    const harness = createHarness();
    const { client } = await connect(harness);
    expect(replyText(await send(client, "!model opus"))).toContain("✅ Model set to anthropic/claude-opus-5-5");
    expect(harness.pi.setModel).toHaveBeenCalledWith(expect.objectContaining({ id: "claude-opus-5-5" }));
    expect(replyText(await send(client, "!thinking high"))).toContain("✅ Thinking level set to high");
    expect(harness.pi.setThinkingLevel).toHaveBeenCalledWith("high");
  });

  it("!! aborts only while an agent turn is running, even with steering enabled", async () => {
    const harness = createHarness();
    const { client, ctx } = await connect(harness);
    expect(replyText(await send(client, "!!"))).toBe("Nothing is running.");
    expect(ctx.abort).not.toHaveBeenCalled();
    await harness.emit("agent_start", {}, ctx);
    const interrupted = await send(client, "!!");
    expect(replyText(interrupted)).toBe("🛑 Interrupting…");
    expect(ctx.abort).toHaveBeenCalledOnce();
    expect(harness.pi.sendUserMessage).not.toHaveBeenCalled();
    // Model changes are refused mid-run.
    expect(replyText(await send(client, "!model opus"))).toContain("busy");
    expect(harness.pi.setModel).not.toHaveBeenCalled();
  });

  it("mirrors a paused Discord run's continuation and mentions the requester once it settles", async () => {
    const harness = createHarness();
    const { client, ctx } = await connect(harness);
    await send(client, "do the thing", undefined, false);
    await vi.waitFor(() => expect(harness.pi.sendUserMessage).toHaveBeenCalledOnce());
    discord.channel.send.mockClear();
    const assistant = (text: string) => ({ message: { role: "assistant", content: [{ type: "text", text }] } });

    await harness.emit("agent_start", {}, ctx);
    await harness.emit("message_end", assistant("part one"), ctx);
    await harness.emit("agent_end", { messages: [], willContinue: true }, ctx);
    // Still busy: a paused run has not settled.
    expect(replyText(await send(client, "!status"))).toContain("**State:** busy");
    await harness.emit("message_end", assistant("part two"), ctx);
    await harness.emit("agent_end", { messages: [] }, ctx);

    const divider = "────────────────────";
    expect(discord.channel.send.mock.calls.map(([text]) => text)).toEqual([
      "part one",
      divider,
      "part two",
      `<@user-1> ${divider}`,
    ]);
    expect(replyText(await send(client, "!status"))).toContain("**State:** idle");
  });

  it("applies the allow-list before running control commands", async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      token: "test-token", guildId: "guild-1", echo: false, allowedUserIds: ["user-1"],
    } as any);
    const harness = createHarness();
    const { client, ctx } = await connect(harness);
    await harness.emit("agent_start", {}, ctx);
    const denied = await send(client, "!!", "intruder");
    expect(replyText(denied)).toContain("not on the allow-list");
    expect(ctx.abort).not.toHaveBeenCalled();
    vi.mocked(loadEffectiveConfig).mockResolvedValue({ token: "test-token", guildId: "guild-1", echo: false });
  });
});
