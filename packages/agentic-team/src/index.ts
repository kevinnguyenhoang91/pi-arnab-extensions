import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Type } from "@oh-my-pi/omptype/typebox";
import { sendNativeNotification } from "pi-durable-inbox";

import { TEAM_COMMANDS } from "./commands.ts";
import { agentsInTeams, resolveAudience } from "./audience.ts";
import { readConsoleAliases } from "./console-alias.ts";
import { IDENTITY_CHANGED_EVENT, RESOLVE_IDENTITY_EVENT, resolveIdentities, type ResolveIdentityRequest } from "./identity-events.ts";
import { InboxDelivery, resolveTeamSender } from "./inbox-delivery.ts";
import { isTeamMessageId, parseInlineMessageId, teamSenderLabel } from "./message-format.ts";
import { DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT, MAX_SEARCH_PATTERN, searchAgents } from "./search.ts";
import { beginSessionTransition } from "./session-transition.ts";
import { normalizeTeamNames, TeamStore } from "./store.ts";
import { detectTmuxTransport, tmuxPaneExists } from "./tmux.ts";
import type { AgentRegistration, RegistrationInput, TeamMessage } from "./types.ts";

const REGISTRATION_ENTRY = "pi-agentic-team-registration";
const TEAM_NOTIFICATION_TYPE = "team-message-notification";
/** The registered name, for scripts the agent runs (bash commands, jobs, watches inherit this process's environment). */
const NAME_ENV = "PI_TEAM_AGENT";

/** How often an idle session checks whether `/model` changed the model it reports to the team. */
const MODEL_POLL_MS = 5_000;

const NAME_OWNER_KEY = Symbol.for("pi-agentic-team.name-owner");

// process.env is shared by everything in the omp process, and one process can host several sessions, each with
// its own copy of this extension. So the variable has an owner, the extension instance that set it, and only that
// instance may remove it.

/** Sets the variable to the agent's exact registered name; with no name, gives it up. */
function claimName(owner: object, name: string | undefined): void {
	if (!name) return releaseName(owner);
	process.env[NAME_ENV] = name;
	Reflect.set(globalThis, NAME_OWNER_KEY, owner);
}

/** Removes the variable, but only if `owner` is the one that set it. */
function releaseName(owner: object): void {
	if (Reflect.get(globalThis, NAME_OWNER_KEY) !== owner) return;
	delete process.env[NAME_ENV];
	Reflect.deleteProperty(globalThis, NAME_OWNER_KEY);
}

/** A value nobody here set (a leftover from outside the process) must not pass for this session's name. */
function clearUnownedName(): void {
	if (Reflect.get(globalThis, NAME_OWNER_KEY) === undefined) delete process.env[NAME_ENV];
}

interface TeamNotificationDetails {
	senderName: string;
	senderAlias?: string;
	messageId?: string;
	delivery?: "inline" | "reference";
}

function toolResult(data: unknown, isError = false) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
		details: data,
		...(isError ? { isError: true } : {}),
	};
}

function messageResult(message: TeamMessage, fromName?: string, fromAlias?: string) {
	return {
		id: message.metadata.id,
		from: message.metadata.from,
		...(fromName ? { from_name: fromName } : {}),
		...(fromAlias ? { from_alias: fromAlias } : {}),
		to: message.metadata.to,
		created_at: message.metadata.created_at,
		reply_to: message.metadata.reply_to,
		broadcast_id: message.metadata.broadcast_id ?? null,
		teams: message.metadata.teams ?? [],
		agents: message.metadata.agents ?? [],
		read_at: message.read_at,
		body: message.body,
	};
}

function modelReference(model: ExtensionContext["model"]): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

export default function teamExtension(pi: ExtensionAPI) {
	const store = new TeamStore(process.env.PI_TEAM_DIR ?? join(homedir(), ".pi", "agentic-team"));
	const nameOwner = {};
	let selfAgentId: string | undefined;
	let selfInstanceId: string | undefined;
	let selfName: string | undefined;
	let inboxDelivery: InboxDelivery | undefined;
	let modelWrites = Promise.resolve();
	/** The model last written to this instance's registration. */
	let reportedModel: string | undefined;
	/** The session this extension speaks for; never set in a subagent. */
	let boundSessionId: string | undefined;
	let identitySession: { sessionId: string; failure?: { error: unknown } } | undefined;

	function setSelfName(name: string | undefined): boolean {
		const changed = selfName !== name;
		selfName = name;
		claimName(nameOwner, name);
		return changed;
	}

	function publishIdentityChange() {
		if (!identitySession) return;
		const { sessionId } = identitySession;
		// Invalidate older lookups before a listener reconciles the new identity.
		identitySession = { sessionId };
		pi.events?.emit(IDENTITY_CHANGED_EVENT, { sessionId });
	}

	pi.events?.on(RESOLVE_IDENTITY_EVENT, (data) => {
		const request = data as ResolveIdentityRequest | undefined;
		const current = identitySession;
		if (!current || current.sessionId !== request?.sessionId || typeof request.respond !== "function") return;
		const binding = selfAgentId && selfInstanceId ? { agentId: selfAgentId, instanceId: selfInstanceId } : undefined;
		// Hand the caller its promise before emit() returns; I/O runs asynchronously.
		request.respond(current.failure ? Promise.reject(current.failure.error) :
			resolveIdentities(store, request, binding).then((result) => {
				if (current !== identitySession) throw new Error("Team identity changed during lookup");
				return result;
			}));
	});

	/** Reports the session's current model when it differs from what the registration says. */
	function syncModel(ctx: ExtensionContext): Promise<void> {
		const model = modelReference(ctx.model);
		if (!selfAgentId || !selfInstanceId || model === reportedModel) return modelWrites;
		reportedModel = model;
		const agentId = selfAgentId;
		const instanceId = selfInstanceId;
		// Preserve selection order: a delayed write cannot undo a newer one.
		modelWrites = modelWrites.then(() => store.updateModel(agentId, instanceId, model)).catch(() => {
			// Optional metadata must not interrupt model selection or messaging.
		});
		return modelWrites;
	}

	pi.registerMessageRenderer<TeamNotificationDetails>(TEAM_NOTIFICATION_TYPE, (message, _options, theme) => {
		const details = message.details;
		const sender = teamSenderLabel(details?.senderName ?? "Team message", details?.senderAlias);
		const id = details?.messageId ? ` ${theme.fg("dim", `(${details.messageId})`)}` : "";
		const line = `${theme.fg("accent", "[team]")} ${theme.fg("accent", sender)}${id}`;
		return { render: () => [line] };
	});

	async function startInboxDelivery(ctx: ExtensionContext): Promise<void> {
		const agentId = requireSelf();
		await inboxDelivery?.stop();
		inboxDelivery = new InboxDelivery(
			store,
			(prompt, message, sender) => {
				sendNativeNotification(pi, {
					customType: TEAM_NOTIFICATION_TYPE,
					content: prompt,
					details: {
						senderName: sender.name,
						...(sender.alias ? { senderAlias: sender.alias } : {}),
						messageId: message.metadata.id,
						delivery: message.metadata.delivery ?? "inline",
					},
				});
			},
			(error) => {
				if (ctx.hasUI) ctx.ui.notify(`Team inbox delivery error: ${error.message}`, "error");
			},
		);
		await inboxDelivery.start(agentId);
	}

	function adopt(registration: AgentRegistration, model: string | undefined): void {
		selfAgentId = registration.agent_id;
		selfInstanceId = registration.instance_id;
		reportedModel = model;
		setSelfName(registration.name);
	}

	function registrationInput(ctx: ExtensionContext, duties: string, name?: string, teams?: string[]): RegistrationInput {
		return {
			duties,
			...(teams !== undefined ? { teams } : {}),
			name,
			model: modelReference(ctx.model),
			sessionId: ctx.sessionManager.getSessionId(),
			cwd: ctx.cwd,
			pid: process.pid,
			transport: detectTmuxTransport(),
		};
	}

	async function registerCurrent(ctx: ExtensionContext, duties: string, name?: string, teams?: string[]): Promise<AgentRegistration> {
		if (ctx.agent.kind !== "main") {
			throw new Error("subagents cannot join a team; only the main session can register");
		}
		const input = registrationInput(ctx, duties, name, teams);
		const release = beginSessionTransition(input.sessionId);
		if (!release) throw new Error("A registration or shutdown is already in progress for this session.");
		try {
			const registration = await store.register(input, selfAgentId);
			adopt(registration, input.model);
			pi.appendEntry(REGISTRATION_ENTRY, { agent_id: registration.agent_id });
			await startInboxDelivery(ctx);
			publishIdentityChange();
			return registration;
		} finally {
			release();
		}
	}

	function requireSelf(): string {
		if (!selfAgentId) {
			throw new Error("this session is not registered; use team_register or /team-agent-register first");
		}
		return selfAgentId;
	}

	async function sendDirectMessage(
		to: string,
		text: string,
		replyTo?: string,
		delivery: "inline" | "reference" = "inline",
	): Promise<TeamMessage> {
		const sender = await store.getAgent(requireSelf());
		const recipient = await store.getAgent(to);
		if (recipient.status !== "active" || !(await isLive(recipient))) {
			throw new Error("recipient is not active and live; message was not sent");
		}
		return store.sendDirect({
			from: sender.agent_id,
			to: recipient.agent_id,
			body: text,
			replyTo,
			delivery,
		});
	}

	async function isLive(registration: AgentRegistration): Promise<boolean> {
		if (registration.status !== "active") return false;
		try {
			process.kill(registration.pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
		}
		if (registration.transport.type === "tmux") return tmuxPaneExists(registration.transport);
		return true;
	}

	async function withLiveness(registration: AgentRegistration) {
		const live = await isLive(registration);
		return {
			...registration,
			is_self: registration.agent_id === selfAgentId,
			live,
			effective_status: registration.status === "active" && !live ? "stale" : registration.status,
		};
	}

	function agentSummary(registration: Awaited<ReturnType<typeof withLiveness>>) {
		return {
			agent_id: registration.agent_id,
			name: registration.name,
			duties: registration.duties,
			teams: registration.teams ?? [],
			status: registration.status,
			live: registration.live,
			effective_status: registration.effective_status,
			is_self: registration.is_self,
		};
	}

	/** Re-registers the session's saved team identity, if it has one. */
	async function restoreCurrent(ctx: ExtensionContext): Promise<void> {
		// A value inherited from outside this process must not pass for this session's name.
		clearUnownedName();
		let restoredId: string | undefined;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== REGISTRATION_ENTRY) continue;
			const value = (entry.data as { agent_id?: unknown } | undefined)?.agent_id;
			restoredId = typeof value === "string" ? value : undefined;
		}
		if (!restoredId) return;
		try {
			const current = await store.getAgent(restoredId);
			if (current.status === "active" && current.pid !== process.pid && (await isLive(current))) {
				throw new Error("team registration is already active in another live omp process");
			}
			const input = registrationInput(ctx, current.duties, current.name);
			adopt(await store.register(input, restoredId), input.model);
			await startInboxDelivery(ctx);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	/** Starts speaking for the session `ctx` now shows: restores its saved registration and answers identity lookups. */
	async function bindSession(ctx: ExtensionContext): Promise<void> {
		const sessionId = ctx.sessionManager.getSessionId();
		boundSessionId = sessionId;
		identitySession = undefined;
		try {
			await restoreCurrent(ctx);
		} catch (error) {
			identitySession = { sessionId, failure: { error } };
			throw error;
		}
		identitySession = { sessionId };
		// Another extension may have attempted reconciliation before this session finished starting.
		publishIdentityChange();
	}

	/** Stops speaking for the bound session: its registration goes inactive and its inbox is no longer delivered. */
	async function releaseSession(): Promise<void> {
		// Release does not demote a live session to a solo one; it stops answering for that session.
		identitySession = undefined;
		boundSessionId = undefined;
		await inboxDelivery?.stop();
		inboxDelivery = undefined;
		const agentId = selfAgentId;
		const instanceId = selfInstanceId;
		selfAgentId = undefined;
		selfInstanceId = undefined;
		reportedModel = undefined;
		// The next session in this process (/new, /resume, a fork) must not keep this one's name.
		setSelfName(undefined);
		if (agentId && instanceId) await store.deactivate(agentId, instanceId);
	}

	/** After /new, /resume or a fork, the old session leaves the team and the new one restores its own registration.
	 * A switch back to the same session (a session reload) keeps everything running. */
	async function followSession(ctx: ExtensionContext): Promise<void> {
		if (ctx.agent.kind !== "main" || ctx.sessionManager.getSessionId() === boundSessionId) return;
		try {
			await releaseSession();
		} finally {
			await bindSession(ctx);
		}
	}

	// Subagents run their own copy of this extension in their own sessions; the team identity, the inbox and the
	// registered name belong to the main session, so a subagent binds nothing.
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent.kind !== "main") return;
		// An idle `/model` change fires no event; poll so the roster and Console stay current.
		ctx.setInterval(() => void syncModel(ctx), MODEL_POLL_MS);
		await bindSession(ctx);
	});

	pi.on("session_switch", (_event, ctx) => followSession(ctx));
	pi.on("session_branch", (_event, ctx) => followSession(ctx));
	pi.on("session_shutdown", () => releaseSession());

	pi.on("turn_start", (_event, ctx) => syncModel(ctx));
	pi.on("agent_end", (_event, ctx) => syncModel(ctx));

	async function recordReceipt(messageId: string | undefined): Promise<void> {
		if (!selfAgentId || !messageId) return;
		try {
			await store.markRead(selfAgentId, messageId);
		} catch {
			// A receipt failure must never block delivery of the actual message.
		}
	}

	pi.on("input", async (event) => {
		await recordReceipt(parseInlineMessageId(event.text) ?? undefined);
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "custom" || event.message.customType !== TEAM_NOTIFICATION_TYPE) return;
		const details = event.message.details as TeamNotificationDetails | undefined;
		if (details?.delivery === "reference") return;
		await recordReceipt(typeof details?.messageId === "string" ? details.messageId : undefined);
	});

	pi.registerCommand(TEAM_COMMANDS.register, {
		description: "Register this session as a team agent: /team-agent-register <duties>",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				if (ctx.hasUI) ctx.ui.notify("Usage: /team-agent-register <duties>", "warning");
				return;
			}
			try {
				const registration = await registerCurrent(ctx, args);
				if (ctx.hasUI) {
					ctx.ui.notify(`Registered team agent ${registration.agent_id} (${registration.name})`, "info");
				}
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`Team registration failed: ${(error as Error).message}`, "error");
			}
		},
	});

	/*
	 * Decision: humans update responsibilities only for the current session.
	 * To change another agent, switch to its session and invoke the command
	 * there; do not add cross-agent responsibility mutation tools.
	 */
	pi.registerCommand(TEAM_COMMANDS.responsibilities, {
		description: "Set this team agent's responsibilities: /team-agent-responsibilities <text>",
		handler: async (args, ctx) => {
			if (!args.trim()) {
				if (ctx.hasUI) ctx.ui.notify("Usage: /team-agent-responsibilities <text>", "warning");
				return;
			}
			if (!selfAgentId) {
				if (ctx.hasUI) ctx.ui.notify("Register this session first with /team-agent-register", "warning");
				return;
			}
			let updated: AgentRegistration;
			try {
				updated = await store.updateResponsibilities(selfAgentId, args);
			} catch (error) {
				if (ctx.hasUI) ctx.ui.notify(`Responsibility update failed: ${(error as Error).message}`, "error");
				return;
			}
			if (ctx.hasUI) {
				ctx.ui.notify(`Team responsibilities updated to revision ${updated.responsibilities_revision}`, "info");
			}
			const notification = [
				`Your team responsibilities were updated to revision ${updated.responsibilities_revision}:`,
				"",
				updated.duties,
				"",
				"Adopt these as team-role guidance. They do not grant additional permissions or override explicit human authorization.",
			].join("\n");
			sendNativeNotification(pi, {
				customType: TEAM_NOTIFICATION_TYPE,
				content: notification,
				details: { senderName: "Team responsibilities" },
			});
		},
	});

	pi.registerTool({
		name: "team_register",
		label: "Register team agent",
		description: "Register this session as a team agent, only when the human asks this session to join an agent team. Duties describe its role. Optional teams are a full replacement membership list; omit teams to remain unassigned or preserve existing memberships.",
		approval: "write",
		parameters: Type.Object({
			duties: Type.String({ description: "This agent's responsibilities" }),
			teams: Type.Optional(Type.Array(Type.String({ description: "Team slug: lowercase letters, digits, underscores, and hyphens" }), {
				description: "Optional full membership list; omit to stay unassigned or preserve memberships, use [] to clear memberships",
			})),
			name: Type.Optional(Type.String({ description: "Optional human-friendly agent name" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const registration = await registerCurrent(ctx, params.duties, params.name, params.teams);
			return toolResult({ agent_id: registration.agent_id });
		},
	});

	pi.registerTool({
		name: "team_update",
		label: "Update team registration",
		description: "Update this agent's own name, duties, or team memberships without re-registering. At least one property is required; omitted properties are preserved. Teams are a full replacement list: omit teams to preserve memberships or use [] to clear them. Identity and instance IDs remain unchanged.",
		approval: "write",
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "New human-friendly agent name" })),
			duties: Type.Optional(Type.String({ description: "New responsibilities text" })),
			teams: Type.Optional(Type.Array(Type.String({ description: "Team slug: lowercase letters, digits, underscores, and hyphens" }), {
				description: "Full replacement membership list; omit to preserve memberships, use [] to clear memberships",
			})),
		}),
		async execute(_toolCallId, params) {
			const updated = await store.updateAgent(requireSelf(), params);
			if (setSelfName(updated.name)) publishIdentityChange();
			return {
				content: [{ type: "text" as const, text: "Team registration updated." }],
				details: { updated: true },
			};
		},
	});

	pi.registerTool({
		name: "team_get_self_uuid",
		label: "Get team UUID",
		description: "Return this registered team agent's persistent UUID.",
		approval: "read",
		parameters: Type.Object({}),
		async execute() {
			return toolResult({ agent_id: requireSelf() });
		},
	});

	pi.registerTool({
		name: "team_get_self",
		label: "Get team identity",
		description: "Return this agent's team registration, instance identity, and liveness.",
		approval: "read",
		parameters: Type.Object({}),
		async execute() {
			const registration = await withLiveness(await store.getAgent(requireSelf()));
			return toolResult({
				...agentSummary(registration),
				instance_id: registration.instance_id,
				responsibilities_revision: registration.responsibilities_revision,
			});
		},
	});

	pi.registerTool({
		name: "team_search_agents",
		label: "Search team agents",
		description: "Find active team registrations by a case-insensitive JavaScript regular expression, tested separately against the registered name, Console alias when available, and agent UUID. Users can edit aliases in the Console, and aliases may change more often than registered names. Use | to search for alternatives. Returns matching fields, team tags when present, and UUIDs for addressing. A match for the calling agent includes is_self: true. Prefer this for targeted lookup; if results are ambiguous, refine the pattern rather than guessing a recipient. Use team_list_agents instead for roster, liveness, model, or inactive/archived details.",
		approval: "read",
		parameters: Type.Object({
			pattern: Type.String({ minLength: 1, maxLength: MAX_SEARCH_PATTERN, description: "Regular expression source without /.../ delimiters, for example ^research|release. Case-insensitive, Unicode-aware." }),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SEARCH_LIMIT, description: `Maximum results (default ${DEFAULT_SEARCH_LIMIT}). A truncated result means there were more matches.` })),
		}),
		async execute(_toolCallId, params, signal) {
			const roster = await store.listAgents();
			const aliases = await readConsoleAliases(store.root, roster, signal);
			const result = await searchAgents(roster.map((agent) => {
				const alias = aliases.get(agent.agent_id);
				return alias ? { ...agent, alias } : agent;
			}), params.pattern, params.limit, signal);
			return toolResult({
				...result,
				agents: result.agents.map((agent) => agent.agent_id === selfAgentId ? { ...agent, is_self: true } : agent),
			});
		},
	});

	pi.registerTool({
		name: "team_list_agents",
		label: "List team agents",
		description: "Browse the team roster, mark this session's entry, and distinguish live, stale, inactive, and archived entries. Includes Console aliases when available and reported provider/model-id for live agents. Optionally list only the members of the given teams (any of them). Use team_search_agents for finding particular agents by name, alias, or UUID.",
		approval: "read",
		parameters: Type.Object({
			teams: Type.Optional(Type.Array(Type.String({ description: "Team slug" }), {
				description: "Only agents in any of these teams. Omit to list every agent. An empty list is invalid.",
			})),
			include_inactive: Type.Optional(Type.Boolean()),
			include_archived: Type.Optional(Type.Boolean()),
		}),
		async execute(_toolCallId, params, signal) {
			const everyone = await store.listAgents(params.include_inactive ?? false, params.include_archived ?? false);
			const agents = params.teams === undefined ? everyone : agentsInTeams(everyone, params.teams);
			const [roster, aliases] = await Promise.all([
				Promise.all(agents.map(withLiveness)),
				readConsoleAliases(store.root, agents.filter((agent) => agent.status !== "deleted"), signal),
			]);
			return toolResult({
				agents: roster.map((agent) => {
					const alias = aliases.get(agent.agent_id);
					return {
						...agentSummary(agent),
						...(alias ? { alias } : {}),
						...(agent.live && agent.model ? { model: agent.model } : {}),
					};
				}),
			});
		},
	});

	pi.registerTool({
		name: "team_delete_member",
		label: "Delete team member",
		description: "Archive a team registration without deleting inbox messages. Active deletion requires confirm=true.",
		approval: "write",
		parameters: Type.Object({
			agent_id: Type.String({ description: "Persistent team agent UUID" }),
			confirm: Type.Optional(Type.Boolean({ description: "Required when deleting an active member" })),
		}),
		async execute(_toolCallId, params) {
			await store.deleteAgent(params.agent_id, params.confirm ?? false);
			if (selfAgentId === params.agent_id) {
				await inboxDelivery?.stop();
				inboxDelivery = undefined;
				selfAgentId = undefined;
				selfInstanceId = undefined;
				setSelfName(undefined);
				pi.appendEntry(REGISTRATION_ENTRY, { agent_id: null });
				publishIdentityChange();
			}
			return {
				content: [{ type: "text" as const, text: "Team member deleted. Inbox preserved." }],
				details: { deleted: true, inbox_preserved: true },
			};
		},
	});

	pi.registerTool({
		name: "team_send_message",
		label: "Send team message",
		description: "Persist a direct message for another active team agent and deliver a custom notification that steers a busy session or starts an idle follow-up turn without entering terminal input. Defaults to inline delivery; use reference delivery for sensitive content. When a response to a direct team message is requested or useful, use team_reply with reply_to instead of addressing a new message manually. A normal assistant response is not delivered to the originating agent. Receipt alone does not require an acknowledgment.",
		approval: "write",
		parameters: Type.Object({
			to: Type.String({ description: "Recipient team agent UUID" }),
			text: Type.String({ description: "Message body" }),
			reply_to: Type.Optional(Type.String({ description: "Optional message UUID being replied to" })),
			delivery: Type.Optional(Type.Union([Type.Literal("inline"), Type.Literal("reference")], {
				description: "inline includes the body in the wake-up; reference sends only metadata and requires an inbox read (default inline)",
			})),
		}),
		async execute(_toolCallId, params, _signal) {
			const message = await sendDirectMessage(params.to, params.text, params.reply_to, params.delivery ?? "inline");
			return toolResult({ message_id: message.metadata.id, persisted: true, wake_status: "queued" });
		},
	});

	pi.registerTool({
		name: "team_broadcast",
		label: "Broadcast to team agents",
		description: "Persist one direct inbox message per selected active agent and deliver native busy/idle notifications. Use only for an intentional group notification. The audience must be said: agents (a list of team agent ids), teams (a list of team names), both (their union), or all: true for every active agent, including unassigned ones; with none of them the call is refused, so a forgotten parameter cannot reach everyone. Use all: true only when everyone really needs it; it cannot be combined with the others. Sender is excluded, duplicate recipients are deduplicated, and inactive agents are skipped and counted. Supports inline or reference delivery. Replies should use team_reply to the sender, never an automatic rebroadcast. Receipt alone does not require an acknowledgment; do not generate automatic acknowledgments or broadcast-reply storms.",
		approval: "write",
		parameters: Type.Object({
			agents: Type.Optional(Type.Array(Type.String({ description: "Team agent UUID" }), {
				description: "Agents to send to, by team agent id. Combines with teams (union). An empty list is invalid.",
			})),
			teams: Type.Optional(Type.Array(Type.String({ description: "Team slug" }), {
				description: "Teams to send to. Combines with agents (union). An empty list is invalid.",
			})),
			all: Type.Optional(Type.Boolean({ description: "true sends to every active agent, including unassigned ones; cannot be combined with agents or teams" })),
			text: Type.String({ description: "Broadcast body" }),
			delivery: Type.Optional(Type.Union([Type.Literal("inline"), Type.Literal("reference")], {
				description: "inline includes the body in each wake-up; reference sends only metadata and requires inbox reads (default inline)",
			})),
		}),
		async execute(_toolCallId, params) {
			const self = requireSelf();
			if (!params.text.trim()) throw new Error("message must not be empty");
			if (params.text.length > 100_000) throw new Error("message exceeds 100000 characters");
			const audience = resolveAudience(params, await store.listAgents(true, false), self);
			const recipients: AgentRegistration[] = [];
			const inactiveAgentIds: string[] = [];
			for (const agent of audience.candidates) {
				if (agent.status === "active" && await isLive(agent)) recipients.push(agent);
				else inactiveAgentIds.push(agent.agent_id);
			}
			const broadcastId = randomUUID();
			const deliveries: Array<{ agent_id: string; message_id: string }> = [];
			const failedAgentIds: string[] = [];
			for (const recipient of recipients) {
				try {
					const message = await store.sendDirect({
						from: self,
						to: recipient.agent_id,
						body: params.text,
						broadcastId,
						teams: audience.teams,
						...(audience.agentNames.length ? { agents: audience.agentNames } : {}),
						delivery: params.delivery ?? "inline",
					});
					deliveries.push({ agent_id: recipient.agent_id, message_id: message.metadata.id });
				} catch {
					failedAgentIds.push(recipient.agent_id);
				}
			}
			return toolResult({
				broadcast_id: broadcastId,
				teams: audience.teams,
				agents: audience.agentIds,
				recipient_count: deliveries.length,
				inactive_count: inactiveAgentIds.length,
				failed_count: failedAgentIds.length,
				deliveries,
				...(failedAgentIds.length ? { failed_agent_ids: failedAgentIds } : {}),
				...(audience.unknownAgentIds.length ? { unknown_agent_ids: audience.unknownAgentIds } : {}),
				persisted: deliveries.length > 0,
				wake_status: deliveries.length > 0 ? "queued" : "no_recipients",
			});
		},
	});

	pi.registerTool({
		name: "team_reply",
		label: "Reply to team message",
		description: "Reply to a direct team message addressed to this agent, including a broadcast delivery. Resolves the original sender automatically and preserves reply threading; unknown and other agents' messages are rejected. Supports inline or reference delivery. Use it when a response to a direct team message is requested or useful: a normal assistant response is not delivered to the originating agent. Receipt alone does not require an acknowledgment. Watch notifications are not direct-reply requests.",
		approval: "write",
		parameters: Type.Object({
			reply_to: Type.String({ description: "Direct message UUID addressed to this agent" }),
			text: Type.String({ description: "Reply body" }),
			delivery: Type.Optional(Type.Union([Type.Literal("inline"), Type.Literal("reference")], {
				description: "inline includes the reply body in the wake-up; reference sends only metadata and requires an inbox read (default inline)",
			})),
		}),
		async execute(_toolCallId, params) {
			const self = requireSelf();
			if (!isTeamMessageId(params.reply_to)) {
				throw new Error("reply_to must identify a direct message addressed to this agent");
			}
			let original: TeamMessage | undefined;
			try {
				[original] = await store.readInbox(self, { messageId: params.reply_to });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (!original || original.metadata.channel !== null || original.metadata.to !== self) {
				throw new Error("reply_to must identify a direct message addressed to this agent");
			}
			const message = await sendDirectMessage(
				original.metadata.from,
				params.text,
				original.metadata.id,
				params.delivery ?? "inline",
			);
			return toolResult({
				message_id: message.metadata.id,
				to: original.metadata.from,
				reply_to: original.metadata.id,
				persisted: true,
				wake_status: "queued",
			});
		},
	});

	pi.registerTool({
		name: "team_read_messages",
		label: "Read team messages",
		description: "Read this agent's direct inbox, including broadcast deliveries. Includes the sender UUID, registered name when known, and Console alias when available. Reading messages automatically records read receipts.",
		approval: "write",
		parameters: Type.Object({
			message_id: Type.Optional(Type.String({ description: "Read one direct message from this agent's inbox" })),
			since: Type.Optional(Type.String({ description: "Return messages after this ISO timestamp" })),
			limit: Type.Optional(Type.Number({ description: "Maximum messages, from 1 to 200; default 50" })),
		}),
		async execute(_toolCallId, params, signal) {
			const options = { since: params.since, limit: params.limit, messageId: params.message_id };
			const self = requireSelf();
			const messages = await store.readInbox(self, options);
			const fromIds = [...new Set(messages.map((message) => message.metadata.from))];
			// Missing sender metadata must not prevent reading an existing message.
			const senders = (await Promise.all(fromIds.map((id) => resolveTeamSender(store, id).catch(() => undefined))))
				.filter((sender) => sender !== undefined);
			const names = new Map(senders.map((sender) => [sender.agent_id, sender.name]));
			const aliases = await readConsoleAliases(store.root, senders.filter((sender) => sender.status !== "deleted"), signal);
			const rendered = [];
			for (const message of messages) {
				const receipt = await store.markRead(self, message.metadata.id);
				const from = message.metadata.from;
				rendered.push(messageResult({ ...message, read_at: receipt.read_at }, names.get(from), aliases.get(from)));
			}
			return toolResult({ messages: rendered });
		},
	});

	pi.registerTool({
		name: "team_message_status",
		label: "Check team message read status",
		description: "Optionally check whether a direct message sent by this agent has been read. Does not notify or wake anyone.",
		approval: "read",
		parameters: Type.Object({
			message_id: Type.String({ description: "Direct message UUID returned by team_send_message, team_reply, or an individual team_broadcast delivery" }),
		}),
		async execute(_toolCallId, params) {
			return toolResult(await store.getMessageStatus(requireSelf(), params.message_id));
		},
	});
}
