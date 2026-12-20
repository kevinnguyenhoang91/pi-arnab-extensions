import { TASK_ITEMS_MAX, taskBreakdownFor } from "../protocol.ts";
import type { TaskBreakdown, TaskItem, WorklistTaskDetail } from "../protocol.ts";
import { cleanWorklistTaskDetails } from "../task-details.ts";

export interface TaskSummary {
	open: number;
	done: number;
	breakdown?: TaskBreakdown;
	items: TaskItem[];
	details?: WorklistTaskDetail[];
}

const isDecimalId = (value: unknown): value is string => typeof value === "string" && /^[0-9]+$/.test(value);
const clip = (value: unknown, n: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, n) : "");

/** Maps the worklist's personal open-task snapshot to the existing Console status. */
export function summariseWorklist(data: unknown): TaskSummary | undefined {
	if (!data || typeof data !== "object") return undefined;
	const { open, items: rows, breakdown: raw, details: rawDetails } = data as { open?: unknown; items?: unknown; breakdown?: unknown; details?: unknown };
	if (typeof open !== "number" || !Number.isSafeInteger(open) || open < 0 || !Array.isArray(rows)) return undefined;
	const items: TaskItem[] = [];
	for (const row of rows) {
		if (items.length >= Math.min(open, TASK_ITEMS_MAX)) break;
		const { id, subject, state, blockedBy } = (row ?? {}) as Partial<Record<keyof TaskItem, unknown>>;
		if (!isDecimalId(id) || (state !== "pending" && state !== "in_progress")) continue;
		// The worklist supplies unresolved blockers, which may belong to another assignee or fall outside these rows.
		const blockers = Array.isArray(blockedBy) ? blockedBy.slice(0, 10).filter(isDecimalId) : [];
		items.push({ id, subject: clip(subject, 120) || "(untitled task)", state, ...(blockers.length ? { blockedBy: blockers } : {}) });
	}
	const breakdown = taskBreakdownFor(raw, open);
	const details = cleanWorklistTaskDetails(rawDetails, items);
	return { open, done: 0, items, ...(breakdown ? { breakdown } : {}), ...(details.length ? { details } : {}) };
}
