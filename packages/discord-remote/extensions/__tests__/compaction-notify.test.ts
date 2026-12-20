import { beforeEach, describe, expect, it, vi } from "vitest";

const discord = vi.hoisted(() => {
  const sent: string[] = [];
  const recordSend = async (text: string) => {
    sent.push(text);
    return { id: `message-${sent.length}` };
  };
  const channel = {
    id: "channel-1",
    name: "test-channel",
    isTextBased: () => true,
    send: vi.fn(recordSend),
    sendTyping: vi.fn(async () => {}),
  };
  return { sent, channel, recordSend, echo: true };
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
    echo: discord.echo,
  })),
  loadChannelBindings: vi.fn(async () => ({})),
  saveChannelBinding: vi.fn(),
  saveConfig: vi.fn(),
  CONFIG_FILE: "/unused/config.json",
  defaultConfigTemplate: "{}",
}));

import registerExtension from "../index.js";

type EventHandler = (event: any) => Promise<unknown>;
type CommandHandler = (args: string, ctx: any) => Promise<void>;

function createHarness() {
  const handlers = new Map<string, EventHandler>();
  const busHandlers = new Map<string, (event: any) => unknown>();
  let commandHandler: CommandHandler | undefined;
  const pi = {
    events: {
      on: vi.fn((name: string, handler: (event: any) => unknown) => {
        busHandlers.set(name, handler);
        return () => busHandlers.delete(name);
      }),
      emit: vi.fn((name: string, event: any) => {
        busHandlers.get(name)?.(event);
      }),
    },
    on: vi.fn((name: string, handler: EventHandler) => {
      handlers.set(name, handler);
    }),
    registerCommand: vi.fn((_name: string, spec: { handler: CommandHandler }) => {
      commandHandler = spec.handler;
    }),
    registerTool: vi.fn(),
    sendUserMessage: vi.fn(),
  };

  registerExtension(pi as any);

  return {
    async start() {
      if (!commandHandler) throw new Error("Command was not registered");
      await commandHandler("start", {
        cwd: "/test-project",
        ui: { notify: vi.fn(), setStatus: vi.fn() },
        agent: { kind: "main" },
        sessionManager: { getSessionId: () => "session-1" },
      });
    },
    async emit(name: string, event: any = {}) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`No handler registered for ${name}`);
      return handler(event);
    },
    has(name: string) {
      return handlers.has(name);
    },
  };
}

describe("compaction lifecycle notifications", () => {
  beforeEach(() => {
    discord.sent.length = 0;
    discord.echo = true;
    vi.clearAllMocks();
    discord.channel.send.mockImplementation(discord.recordSend);
  });

  const autoStart = (reason: string) => ({ reason, action: "context-full" });
  const autoEnd = (overrides: Record<string, unknown> = {}) => ({
    action: "context-full",
    result: undefined,
    aborted: false,
    willRetry: false,
    ...overrides,
  });

  it("listens to OMP's compaction events", () => {
    const harness = createHarness();
    for (const name of ["auto_compaction_start", "session_before_compact", "session_compact", "auto_compaction_end"]) {
      expect(harness.has(name)).toBe(true);
    }
  });

  it("posts a start message with the threshold reason of an automatic compaction", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_start", autoStart("threshold"));
    await harness.emit("session_before_compact", {});
    expect(discord.sent).toEqual(["🗜️ Compacting context… (context threshold reached)"]);
  });

  it("posts the overflow reason, then treats a compaction without auto start as manual", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_start", autoStart("overflow"));
    await harness.emit("session_before_compact", {});
    await harness.emit("session_before_compact", {});

    expect(discord.sent).toEqual([
      "🗜️ Compacting context… (context overflow recovery)",
      "🗜️ Compacting context… (manual /compact)",
    ]);
  });

  it("does not send anything when Discord is not connected", async () => {
    const harness = createHarness();
    // Never call start() — no client, no channel.
    await harness.emit("auto_compaction_start", autoStart("threshold"));
    await harness.emit("session_before_compact", {});
    await harness.emit("session_compact", { compactionEntry: { tokensBefore: 1000 } });
    await harness.emit("auto_compaction_end", autoEnd({ errorMessage: "boom" }));
    expect(discord.sent).toEqual([]);
  });

  it("session_before_compact returns undefined so compaction is never cancelled", async () => {
    const harness = createHarness();
    await harness.start();
    const result = await harness.emit("session_before_compact", {});
    expect(result).toBeUndefined();
  });

  it("posts a done message with formatted tokensBefore", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("session_compact", { compactionEntry: { tokensBefore: 123456 }, fromExtension: false });
    expect(discord.sent).toEqual(["✅ Compaction done — 123,456 tokens before."]);
  });

  it("posts a done message without tokens when unknown", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("session_compact", {});
    expect(discord.sent).toEqual(["✅ Compaction done."]);
  });

  it("posts a cancelled message for aborted automatic compactions", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_end", autoEnd({ aborted: true }));
    expect(discord.sent).toEqual(["🛑 Compaction cancelled."]);
  });

  it("posts an error message for failed automatic compactions, noting a retry", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_end", autoEnd({ errorMessage: "Context overflow recovery failed: model error" }));
    await harness.emit("auto_compaction_end", autoEnd({ errorMessage: "rate limited", willRetry: true }));
    expect(discord.sent).toEqual([
      "❌ Compaction failed: Context overflow recovery failed: model error",
      "❌ Compaction failed: rate limited (retrying)",
    ]);
  });

  it("stays silent for skipped and successful automatic compactions", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_end", autoEnd({ skipped: true, errorMessage: "nothing to compact" }));
    await harness.emit("auto_compaction_end", autoEnd({ result: { summary: "ok" } }));
    expect(discord.sent).toEqual([]);
  });

  it("does not send a separate cancellation message on a clean start→done cycle", async () => {
    const harness = createHarness();
    await harness.start();

    await harness.emit("auto_compaction_start", autoStart("threshold"));
    await harness.emit("session_before_compact", {});
    await harness.emit("session_compact", { compactionEntry: { tokensBefore: 50000 } });
    await harness.emit("auto_compaction_end", autoEnd({ result: { summary: "ok" } }));

    expect(discord.sent).toEqual([
      "🗜️ Compacting context… (context threshold reached)",
      "✅ Compaction done — 50,000 tokens before.",
    ]);
  });
});
