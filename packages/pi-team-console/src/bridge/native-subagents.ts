import type { AsyncJobSnapshot } from "@oh-my-pi/pi-coding-agent";
import type { AgentProgress, SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";

import { STATUS_ITEMS_MAX, type StatusItem } from "../protocol.ts";
import { MAX_SUBAGENT_MODELS, reportedModelRef } from "../subagent-model.ts";

const MAX_KNOWN_MODELS = 256;
const THINKING_SUFFIX = /:(?:inherit|off|minimal|low|medium|high|xhigh|max|persistent)$/;

interface Entry {
	name: string;
	detail?: string;
	startedAt: number;
	tokens?: number;
	model?: string;
}

/** What an `update` changed: nothing, only token counts (worth throttling), or what the lists show. */
export type SubagentChange = "none" | "tokens" | "items";

/** A `task` tool result as it arrives in tool events: OMP's details shape, every field checked before use. */
type TaskResult = { details?: Partial<Pick<TaskToolDetails, "progress" | "results">> } | undefined;
type Reported = Partial<Pick<AgentProgress & SingleResult, "id" | "agent" | "description" | "status" | "tokens" | "resolvedModel" | "resolvedModelIdentity">>;

const clip = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

function records(list: unknown): Reported[] {
	return Array.isArray(list) ? list.filter((record): record is Reported => Boolean(record) && typeof record === "object") : [];
}

/** The effective provider/model-id of a progress record or result; the thinking suffix OMP may add is dropped. */
function modelOf(record: Reported): string | undefined {
	const raw = typeof record.resolvedModelIdentity === "string" ? record.resolvedModelIdentity : record.resolvedModel;
	return typeof raw === "string" ? reportedModelRef(raw.replace(THINKING_SUFFIX, "")) : undefined;
}

/**
 * OMP's native subagents as the console's status lists show them. Foreground `task` calls report each
 * subagent's progress in their tool updates; background spawns outlive the call and are read from the
 * session's async job snapshot. Correlation is by tool call and agent ids only.
 */
export class NativeSubagents {
	private readonly calls = new Map<string, Map<string, Entry>>();
	private jobsShown = new Map<string, Entry>();
	/** Models seen per agent id, so a background agent keeps showing the model its spawn reported. */
	private readonly models = new Map<string, string>();
	private readonly sent = new Map<string, string[]>();
	private readonly publish: (toolCallId: string, models: string[]) => void;

	constructor(publish: (toolCallId: string, models: string[]) => void) {
		this.publish = publish;
	}

	get count(): number {
		return this.entries().size;
	}

	/** A `task` call's partial result: its live progress records. */
	update(toolCallId: unknown, partialResult: unknown): SubagentChange {
		const progress = (partialResult as TaskResult)?.details?.progress;
		if (typeof toolCallId !== "string" || !Array.isArray(progress)) return "none";
		const before = this.calls.get(toolCallId) ?? new Map<string, Entry>();
		const next = new Map<string, Entry>();
		const models: string[] = [];
		for (const record of records(progress)) {
			if (typeof record.id !== "string" || !record.id) continue;
			const model = modelOf(record);
			if (model) {
				this.remember(record.id, model);
				models.push(model);
			}
			if (record.status !== "running" && record.status !== "pending") continue;
			const agent = clip(record.agent, 40);
			next.set(record.id, {
				name: clip(record.description, 80) || agent || "subagent",
				...(agent ? { detail: agent } : {}),
				startedAt: before.get(record.id)?.startedAt ?? Date.now(),
				...(typeof record.tokens === "number" && Number.isFinite(record.tokens) ? { tokens: Math.max(0, Math.round(record.tokens)) } : {}),
				...(model ? { model } : {}),
			});
		}
		this.calls.set(toolCallId, next);
		this.sendModels(toolCallId, models);
		return changeBetween(before, next);
	}

	/** The call returned: its foreground subagents are done; background ones continue as jobs. */
	end(toolCallId: unknown, result: unknown): boolean {
		if (typeof toolCallId !== "string") return false;
		const details = (result as TaskResult)?.details;
		const models: string[] = [];
		for (const list of [details?.progress, details?.results]) {
			for (const record of records(list)) {
				const model = modelOf(record);
				if (!model) continue;
				if (typeof record.id === "string" && record.id) this.remember(record.id, model);
				models.push(model);
			}
		}
		this.sendModels(toolCallId, models);
		this.sent.delete(toolCallId);
		const had = (this.calls.get(toolCallId)?.size ?? 0) > 0;
		this.calls.delete(toolCallId);
		return had;
	}

	/** Running background `task` jobs of this session; true when what the lists show changed. */
	jobs(snapshot: AsyncJobSnapshot | null): boolean {
		const next = new Map<string, Entry>();
		for (const job of snapshot?.running ?? []) {
			if (job.type !== "task" || job.status !== "running") continue;
			const id = job.agentId ?? job.id;
			const model = this.models.get(id);
			next.set(id, {
				name: clip(job.intent, 80) || clip(job.label, 80) || "subagent",
				...(typeof job.completionPercent === "number" ? { detail: `${Math.round(job.completionPercent)}% done` } : {}),
				startedAt: job.startTime,
				...(model ? { model } : {}),
			});
		}
		const change = changeBetween(this.jobsShown, next);
		this.jobsShown = next;
		return change !== "none";
	}

	/** Oldest first, capped; `count` covers any that do not fit. */
	items(): StatusItem[] {
		return [...this.entries().values()]
			.sort((a, b) => a.startedAt - b.startedAt)
			.slice(0, STATUS_ITEMS_MAX)
			.map(({ name, detail, startedAt, tokens, model }) => ({ name, ...(detail ? { detail } : {}), startedAt, depth: 1, ...(tokens !== undefined ? { tokens } : {}), ...(model ? { model } : {}) }));
	}

	/** True when anything was shown. */
	clear(): boolean {
		const had = this.count > 0;
		this.calls.clear();
		this.jobsShown.clear();
		this.models.clear();
		this.sent.clear();
		return had;
	}

	/** A foreground record wins over the job row of the same agent. */
	private entries(): Map<string, Entry> {
		const all = new Map(this.jobsShown);
		for (const call of this.calls.values()) for (const [id, entry] of call) all.set(id, entry);
		return all;
	}

	private remember(id: string, model: string): void {
		this.models.delete(id);
		this.models.set(id, model);
		if (this.models.size > MAX_KNOWN_MODELS) this.models.delete(this.models.keys().next().value!);
	}

	private sendModels(toolCallId: string, reported: string[]): void {
		const models = [...new Set(reported)].slice(0, MAX_SUBAGENT_MODELS);
		if (!models.length) return;
		const previous = this.sent.get(toolCallId);
		if (previous?.length === models.length && previous.every((model, i) => model === models[i])) return;
		this.sent.set(toolCallId, models);
		this.publish(toolCallId, models);
	}
}

function changeBetween(before: Map<string, Entry>, next: Map<string, Entry>): SubagentChange {
	if (before.size !== next.size) return "items";
	let tokens = false;
	for (const [id, entry] of next) {
		const old = before.get(id);
		if (!old || old.name !== entry.name || old.detail !== entry.detail || old.model !== entry.model || old.startedAt !== entry.startedAt) return "items";
		if (old.tokens !== entry.tokens) tokens = true;
	}
	return tokens ? "tokens" : "none";
}
