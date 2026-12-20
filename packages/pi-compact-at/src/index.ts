import { basename } from "node:path";

import type { AgentEndEvent, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

import { configPath, readDefault, writeDefault } from "./config.ts";
import { decide } from "./decide.ts";
import { MIN_LIMIT, checkLimit, formatTokens, parseLimit } from "./limit.ts";
import { CHANGED_CHANNEL, TRIGGERED_CHANNEL, registerLimitApi, type LimitSource, type LimitState, type Triggered } from "./status-api.ts";
import { watchFile } from "./watch.ts";

/** Session entry holding this session's choice; the latest one on the branch wins. */
export const LIMIT_ENTRY = "pi-compact-at:limit";

/** This session's choice: follow the default (nothing chosen), no limit, or its own limit. */
export type Choice = { kind: "default" } | { kind: "off" } | { kind: "set"; limit: number };

function notify(ctx: ExtensionContext | undefined, message: string, level: "info" | "warning" | "error" = "info"): void {
	try {
		ctx?.ui?.notify(message, level);
	} catch {
		// No UI (print mode) or a stale context: the notice is best effort.
	}
}

/** The latest choice saved in this session. `{limit: 250000}`, `{limit: null}` (off) and `{limit: "default"}`. */
export function savedChoice(ctx: ExtensionContext): Choice {
	let found: Choice = { kind: "default" };
	try {
		for (const entry of ctx.sessionManager.getEntries() as Array<{ type?: string; customType?: string; data?: { limit?: unknown } }>) {
			if (entry.type !== "custom" || entry.customType !== LIMIT_ENTRY) continue;
			const wanted = entry.data?.limit;
			if (wanted === "default") found = { kind: "default" };
			else if (wanted === null) found = { kind: "off" };
			else if (typeof wanted === "number" && checkLimit(wanted).ok) found = { kind: "set", limit: wanted };
		}
	} catch {
		// Unreadable session: follow the default.
	}
	return found;
}

/** A run that the person stopped: its last assistant message ended with `stopReason: "aborted"`. */
export function endedAborted(messages: AgentEndEvent["messages"]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "assistant") return message.stopReason === "aborted";
	}
	return false;
}

export default function piCompactAt(pi: ExtensionAPI): void {
	const path = configPath();
	let choice: Choice = { kind: "default" };
	/** The default from the config file; the last good one is kept while the file has a problem. */
	let defaultLimit: number | null = null;
	let lastProblem: string | undefined;
	let ctxRef: ExtensionContext | undefined;
	/** The session whose saved choice is in force. */
	let boundSession: string | undefined;
	/** What was last announced as the limit in force. */
	let reported: { limit: number | null; source: LimitSource } = { limit: null, source: "none" };
	/** Limit-triggered compactions in a row that were followed by a still-over-limit size. */
	let futile = 0;
	/** The last compaction was ours and its outcome has not been seen yet. */
	let awaitingResult = false;
	let gaveUp = false;
	let unsubscribeApi: (() => void) | undefined;
	let stopWatching: (() => void) | undefined;

	function reset(): void {
		futile = 0;
		awaitingResult = false;
		gaveUp = false;
	}

	function effective(): { limit: number | null; source: LimitSource } {
		if (choice.kind === "set") return { limit: choice.limit, source: "session" };
		if (choice.kind === "default" && defaultLimit !== null) return { limit: defaultLimit, source: "default" };
		return { limit: null, source: "none" };
	}

	/** Reads the config file; a bad edit keeps the last good default and is reported once. */
	function refreshDefault(): void {
		const read = readDefault(path);
		if (read.ok) {
			defaultLimit = read.limit;
			lastProblem = undefined;
			return;
		}
		if (read.problem !== lastProblem) {
			lastProblem = read.problem;
			notify(ctxRef, `${read.problem}. Keeping ${defaultLimit === null ? "no default limit" : `the last default (${formatTokens(defaultLimit)})`} until it is fixed.`, "warning");
		}
	}

	/** Brings the limit in force up to date (the file may have been edited) and announces a change. */
	function sync(announce = true): void {
		refreshDefault();
		const now = effective();
		if (now.limit === reported.limit && now.source === reported.source) return;
		reported = now;
		reset();
		if (announce) pi.events.emit(CHANGED_CHANNEL, { limit: now.limit, source: now.source });
	}

	function choose(next: Choice): void {
		choice = next;
		pi.appendEntry(LIMIT_ENTRY, { limit: next.kind === "set" ? next.limit : next.kind === "off" ? null : "default" });
		sync();
		if (ctxRef && effective().limit !== null) evaluate(ctxRef, false);
	}

	/** Runs at the end of a run (and when the limit changes while idle). Never mid-run: compacting aborts the run. */
	function evaluate(ctx: ExtensionContext, aborted: boolean): void {
		sync();
		const limit = effective().limit;
		let tokens: number | null = null;
		try {
			const usage = ctx.getContextUsage();
			tokens = typeof usage?.tokens === "number" ? usage.tokens : null;
		} catch {
			return; // a stale context: nothing to measure
		}
		if (limit !== null && tokens !== null && awaitingResult) {
			awaitingResult = false;
			if (tokens >= limit) futile += 1;
		}
		if (limit !== null && tokens !== null && tokens < limit) reset();

		const decision = decide({ limit, tokens, aborted, idle: ctx.isIdle(), queued: ctx.hasPendingMessages(), futile });
		if (decision.action === "giveUp") {
			if (!gaveUp) notify(ctx, decision.message, "warning");
			gaveUp = true;
			return;
		}
		if (decision.action !== "compact" || limit === null || tokens === null) return;

		awaitingResult = true;
		const trigger: Triggered = { limit, tokens: Math.round(tokens) };
		pi.events.emit(TRIGGERED_CHANNEL, trigger);
		notify(ctx, `Compacting: context reached your ${formatTokens(limit)} limit (${formatTokens(trigger.tokens)})…`);
		// A failure reaches onError, a rejection of the returned promise, or both (depending on the mode): report it once.
		let failed = false;
		const fail = (error: unknown): void => {
			if (failed) return;
			failed = true;
			awaitingResult = false;
			notify(ctx, `Compaction failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		};
		ctx.compact({ onError: fail }).catch(fail);
	}

	const contextNow = (): string => {
		try {
			const used = ctxRef?.getContextUsage()?.tokens;
			return typeof used === "number" ? ` The context is now ${formatTokens(used)}.` : "";
		} catch {
			return "";
		}
	};

	const defaultText = (): string => (defaultLimit === null ? "no default limit" : `a default of ${formatTokens(defaultLimit)}`);

	function status(): LimitState {
		sync();
		const now = effective();
		const file = basename(path);
		let message: string;
		if (now.source === "session") message = `Compacts when a run ends with the context at ${formatTokens(now.limit!)} or more (this session's limit).${contextNow()}`;
		else if (now.source === "default") message = `Compacts when a run ends with the context at ${formatTokens(now.limit!)} or more (the default from ${file}).${contextNow()}`;
		else if (choice.kind === "off") message = `Compaction is off for this session${defaultLimit === null ? "" : ` (the default is ${formatTokens(defaultLimit)}; /compact-at default follows it)`}.`;
		else message = `No compaction limit. Use /compact-at 250k for this session, or /compact-at global 250k for every session without its own.`;
		return { ...now, message };
	}

	/** Everything a person can type after `/compact-at`. */
	function apply(text: string): { ok: boolean; message: string } {
		const words = text.trim().split(/\s+/).filter(Boolean);
		const [first, ...rest] = words;
		if (first === undefined || first.toLowerCase() === "status") return { ok: true, message: status().message };
		if (first.toLowerCase() === "default" && rest.length === 0) {
			choose({ kind: "default" });
			return { ok: true, message: `This session now follows the default (${defaultText()}).` };
		}
		if (first.toLowerCase() === "global") {
			if (rest.length === 0) {
				refreshDefault();
				return { ok: true, message: defaultLimit === null ? `No default limit. Use /compact-at global 250k to set one (it is kept in ${path}).` : `The default limit is ${formatTokens(defaultLimit)} for sessions without their own (kept in ${path}).` };
			}
			const parsed = parseLimit(rest.join(" "));
			if (!parsed.ok) return { ok: false, message: parsed.error };
			const written = writeDefault(path, parsed.limit);
			if (!written.ok) return { ok: false, message: written.error };
			sync();
			if (ctxRef && effective().limit !== null) evaluate(ctxRef, false);
			return {
				ok: true,
				message: parsed.limit === null ? "Default limit removed. Running sessions drop it within a moment." : `Default limit set to ${formatTokens(parsed.limit)} for sessions without their own. Running sessions pick it up within a moment (they compact when their next run ends).`,
			};
		}
		const parsed = parseLimit(words.join(" "));
		if (!parsed.ok) return { ok: false, message: parsed.error };
		choose(parsed.limit === null ? { kind: "off" } : { kind: "set", limit: parsed.limit });
		if (parsed.limit === null) return { ok: true, message: defaultLimit === null ? "Compaction limit removed." : `Compaction is off for this session (the default is ${formatTokens(defaultLimit)}; /compact-at default follows it).` };
		return { ok: true, message: `Will compact when a run ends with the context at ${formatTokens(parsed.limit)} or more.` };
	}

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		boundSession = ctx.sessionManager.getSessionId();
		reset();
		choice = savedChoice(ctx);
		refreshDefault();
		reported = effective(); // known from the start: nothing to announce
		// Answering only once the saved limit is known: a reader that asks earlier gets no answer and asks again.
		unsubscribeApi?.();
		unsubscribeApi = registerLimitApi(pi, { status, apply });
		// A session that is idle never ends a run or gets asked, so it would not learn of an edit to the
		// default (by hand, or /compact-at global in another session) until its next turn. Watch the file:
		// sync() announces a change, and the console and anything else listening update at once.
		stopWatching?.();
		stopWatching = watchFile(path, () => sync());
	});

	/** `/new`, `/resume` and forks keep this runtime: take up the other session's saved choice and announce a change. */
	const switched = async (_event: unknown, ctx: ExtensionContext): Promise<void> => {
		ctxRef = ctx;
		const id = ctx.sessionManager.getSessionId();
		if (id === boundSession) return; // the same session re-opened: nothing changed
		boundSession = id;
		reset();
		choice = savedChoice(ctx);
		sync();
	};
	pi.on("session_switch", switched);
	pi.on("session_branch", switched);

	pi.on("session_shutdown", async () => {
		stopWatching?.();
		stopWatching = undefined;
	});

	// Only the run's last end: an end with a continuation scheduled is mid-run, and compacting would abort it.
	pi.on("agent_end", async (event, ctx) => {
		if (event.willContinue === true) return;
		ctxRef = ctx;
		evaluate(ctx, endedAborted(event.messages));
	});

	pi.registerCommand("compact-at", {
		description: `Compact at a token limit: /compact-at 250k (min ${formatTokens(MIN_LIMIT)}), off, default (follow the global default), global 250k (set the default); no argument shows it`,
		getArgumentCompletions: (prefix) => ["250k", "500k", "off", "default", "global"].filter((value) => value.startsWith(prefix.trim().toLowerCase())).map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const result = apply(args);
			notify(ctx, result.message, result.ok ? "info" : "warning");
		},
	});
}
