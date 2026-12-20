import { join, resolve } from "node:path";

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { sendNativeNotification } from "pi-durable-inbox";
import { temporaryOutputRoot } from "pi-output-store";
import { Type } from "@oh-my-pi/omptype/typebox";

import { formatJobList, formatJobsStatus, jobNotificationText } from "./format.ts";
import { registerJobStatusApi } from "./status-api.ts";
import { colorStatus } from "./status-color.ts";
import { JobSupervisor } from "./supervisor.ts";
import type { JobTask } from "./types.ts";

const TOOL_NAMES = ["job_run", "job_status", "job_logs", "job_export", "job_kill", "job_clear"] as const;
const JOB_NOTIFICATION_TYPE = "background-job-finished";

interface JobNotificationDetails {
	id: string;
	name: string;
	status: JobTask["status"];
	error: string | null;
}

function toolResult(data: unknown) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
		details: data,
	};
}

function jobStatusSummary(task: JobTask) {
	return {
		id: task.id,
		name: task.name,
		status: task.status,
		pid: task.pid,
		created_at: task.created_at,
		completed_at: task.completed_at,
		exit_code: task.exit_code,
		signal: task.signal,
		error: task.error,
		timeout_seconds: task.timeout_seconds,
		deadline_at: task.deadline_at,
	};
}

export default function backgroundJobsExtension(pi: ExtensionAPI) {
	const root = process.env.PI_JOBS_DIR ?? join(process.cwd(), ".pi", "jobs");
	const outputRoot = process.env.PI_JOBS_OUTPUT_DIR ?? temporaryOutputRoot("background-jobs");
	let sessionId: string | undefined;
	let statusUi: ExtensionContext["ui"] | undefined;
	let loadConflict: string | null = null;

	const deliver = (task: JobTask): void => {
		const details: JobNotificationDetails = {
			id: task.id,
			name: task.name,
			status: task.status,
			error: task.error,
		};
		sendNativeNotification(pi, {
			customType: JOB_NOTIFICATION_TYPE,
			content: jobNotificationText(task),
			details,
		});
	};
	const onStateChange = (): void => refreshStatus();
	const onError = (error: Error): void => {
		statusUi?.notify(`Background job error: ${error.message}`, "error");
	};
	const newSupervisor = (): JobSupervisor => new JobSupervisor(root, deliver, onStateChange, onError, 2_000, outputRoot);
	let supervisor = newSupervisor();

	function owningSessionId(): string {
		if (!sessionId) throw new Error("job session is not initialized");
		return sessionId;
	}

	function refreshStatus(): void {
		if (!statusUi || !sessionId) return;
		const tasks = supervisor.list(sessionId);
		const unseen = supervisor.unseenFinished(sessionId);
		const text = formatJobsStatus(tasks, unseen);
		const tone = tasks.some((task) => task.status === "running") ? "info" : "standard";
		statusUi.setStatus("pi-background-jobs", text ? colorStatus(text, tone) : undefined);
	}

	function guardConflicts(): void {
		if (loadConflict) throw new Error(loadConflict);
	}

	const statusApiUnsub = registerJobStatusApi(pi, () => sessionId ? supervisor.list(sessionId).map(jobStatusSummary) : []);

	pi.registerMessageRenderer<JobNotificationDetails>(JOB_NOTIFICATION_TYPE, (message, _options, theme) => {
		const task = message.details;
		const status = task?.status ?? "completed";
		const color = status === "completed" ? "success" : status === "failed" ? "error" : status === "killed" ? "warning" : "accent";
		const name = task?.name ?? "Background job";
		const id = task?.id ?? "unknown";
		const error = task?.error ? `\n${theme.fg("error", task.error)}` : "";
		const text = `${theme.fg(color, `[job ${status}]`)} ${theme.fg("accent", name)} ${theme.fg("dim", `(${id})`)}${error}`;
		const rows = text.split("\n");
		return { render: () => rows };
	});

	async function bindSession(ctx: ExtensionContext): Promise<void> {
		statusUi = ctx.hasUI ? ctx.ui : undefined;
		const nextSessionId = ctx.sessionManager.getSessionId();
		sessionId = nextSessionId;
		await supervisor.restore(nextSessionId);
		refreshStatus();
	}

	async function switchSession(ctx: ExtensionContext): Promise<void> {
		if (ctx.sessionManager.getSessionId() === sessionId) return;
		statusUi?.setStatus("pi-background-jobs", undefined);
		sessionId = undefined;
		const previous = supervisor;
		supervisor = newSupervisor();
		await previous.shutdown();
		await bindSession(ctx);
	}

	pi.on("session_start", async (_event, ctx) => {
		statusUi?.setStatus("pi-background-jobs", undefined);
		sessionId = undefined;
		const existing = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
		const conflicts = TOOL_NAMES.filter((name) => {
			const tool = existing.get(name);
			return tool !== undefined && !JSON.stringify(tool.sourceInfo ?? "").includes("pi-background-jobs");
		});
		loadConflict = conflicts.length
			? `pi-background-jobs refused to operate: job tool names are owned by another extension: ${conflicts.join(", ")}`
			: null;
		if (loadConflict && ctx.hasUI) ctx.ui.notify(loadConflict, "error");

		await bindSession(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => { await switchSession(ctx); });
	pi.on("session_branch", async (_event, ctx) => { await switchSession(ctx); });

	pi.on("session_shutdown", async () => {
		statusUi?.setStatus("pi-background-jobs", undefined);
		statusUi = undefined;
		statusApiUnsub();
		sessionId = undefined;
		await supervisor.shutdown();
	});

	pi.registerCommand("bg-jobs", {
		description: "List session background jobs, or permanently remove finished jobs with /bg-jobs clear",
		getArgumentCompletions: (prefix) => {
			if (!"clear".startsWith(prefix.trim())) return null;
			return [{ value: "clear", label: "clear", description: "Remove finished jobs, metadata, and logs" }];
		},
		handler: async (args, ctx) => {
			const currentSession = owningSessionId();
			const action = args.trim();
			if (action === "clear") {
				const removed = await supervisor.clearFinished(currentSession);
				ctx.ui.notify(`Removed ${removed.length} finished job${removed.length === 1 ? "" : "s"}.`, "info");
				return;
			}
			if (action) {
				ctx.ui.notify("Usage: /bg-jobs [clear]", "warning");
				return;
			}
			ctx.ui.notify(formatJobList(supervisor.list(currentSession)), "info");
			supervisor.markSeen(currentSession);
		},
	});

	pi.registerTool({
		name: "job_run",
		label: "Run background job",
		description: "Start a named long-running shell command as a background job and return immediately with a task ID. Use job_run instead of bash for commands expected to run for a long time, such as test suites, dev servers, watchers, or builds. Output is privately stored under the OS temporary directory and bounded by two-segment byte rotation. Exiting omp or switching to another session stops running jobs; history is retained but jobs are never relaunched. Completion automatically sends a notification and follow-up turn, so do not sleep or repeatedly call job_status/job_logs merely to wait. Use job_status for deliberate inspection, job_logs only when output is needed, and job_kill when the user asks to stop a job or it is no longer needed. Output paths are internal: use job_logs for bounded inspection and job_export to save all retained output to a permanent path.",
		approval: "exec",
		parameters: Type.Object({
			name: Type.String({ description: "Short human-readable job name for the footer and notifications" }),
			command: Type.String({ description: "Shell command, executed as /bin/bash -c with the current environment" }),
			timeoutSeconds: Type.Optional(Type.Number({ description: "Optional absolute timeout in integer seconds" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			guardConflicts();
			const task = await supervisor.start(owningSessionId(), {
				name: params.name,
				command: params.command,
				cwd: ctx.cwd,
				timeoutSeconds: params.timeoutSeconds,
			});
			return toolResult({ id: task.id });
		},
	});

	pi.registerTool({
		name: "job_status",
		label: "Background job status",
		description: "Inspect one background job by exact ID or unique prefix, or list all running/recent jobs owned by this session. This is point-in-time inspection, not a waiting primitive.",
		approval: "read",
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Optional exact job ID or unique prefix" })),
		}),
		execute(_toolCallId, params) {
			guardConflicts();
			const currentSession = owningSessionId();
			const tasks = params.taskId
				? [jobStatusSummary(supervisor.resolve(params.taskId, currentSession).task)]
				: supervisor.list(currentSession).map(jobStatusSummary);
			return Promise.resolve(toolResult({ tasks }));
		},
	});

	pi.registerTool({
		name: "job_logs",
		label: "Background job logs",
		description: "Read bounded recent output from a background job owned by this session. Reads are capped at 50 KB and span the current and previous temporary output segments. The result includes omitted_lines only when rotation has physically discarded older output.",
		approval: "read",
		parameters: Type.Object({
			taskId: Type.String({ description: "Exact job ID or unique prefix" }),
			maxBytes: Type.Optional(Type.Number({ description: "Bytes to read, from 1 to 50000; default 50000" })),
			tail: Type.Optional(Type.Boolean({ description: "Read the tail when true (default), otherwise the head" })),
		}),
		async execute(_toolCallId, params) {
			guardConflicts();
			const logs = await supervisor.readLogs(params.taskId, owningSessionId(), params.tail ?? true, params.maxBytes);
			const notices: string[] = [];
			if (logs.omitted_lines) notices.push(`${logs.omitted_lines} earlier lines omitted by output rotation.`);
			if (logs.truncated) notices.push(`Showing ${logs.tail ? "last" : "first"} ${logs.bytesRead} retained bytes from the current and previous output segments.`);
			const prefix = notices.length ? `${notices.join("\n")}\n\n` : "";
			return {
				content: [{ type: "text" as const, text: prefix + logs.text }],
				details: logs,
			};
		},
	});

	pi.registerTool({
		name: "job_export",
		label: "Export background job output",
		description: "Atomically save a consistent point-in-time snapshot of all retained background-job output to an explicit destination. Use only when retained output must be saved to a permanent file; use job_logs for ordinary bounded inspection. Exports both retained segments in chronological order and is not limited to the 50 KB job_logs read cap. For a running job, the snapshot includes output captured at export time; export after the completion notification when final output is required. Relative destinations resolve against the session working directory. Existing destinations are refused unless overwrite is true. Exported files are independent of later job_clear operations.",
		approval: "write",
		parameters: Type.Object({
			taskId: Type.String({ description: "Exact job ID or unique prefix" }),
			path: Type.String({ minLength: 1, description: "Destination file path, absolute or relative to the session working directory" }),
			overwrite: Type.Optional(Type.Boolean({ description: "Replace an existing destination atomically when true; default false" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			guardConflicts();
			const result = await supervisor.exportOutput(params.taskId, owningSessionId(), resolve(ctx.cwd, params.path), params.overwrite ?? false);
			return toolResult(result);
		},
	});

	pi.registerTool({
		name: "job_kill",
		label: "Kill background job",
		description: "Stop a running background job owned by this session, including its POSIX process group. Waits for final status and flushed output.",
		approval: "write",
		parameters: Type.Object({
			taskId: Type.String({ description: "Exact job ID or unique prefix" }),
		}),
		async execute(_toolCallId, params) {
			guardConflicts();
			const task = await supervisor.kill(params.taskId, owningSessionId());
			return toolResult({ status: task.status });
		},
	});

	pi.registerTool({
		name: "job_clear",
		label: "Clear finished background jobs",
		description: "Permanently delete metadata and all temporary output segments for one finished job, or every finished job owned by this session. Output deletion includes rotated segments and omitted-line accounting. Provide exactly one of taskId or allFinished:true. Clear jobs only when their output is no longer needed; deletion is permanent. Do not clear failed jobs before their logs have been inspected or deliberately deemed unnecessary. Running jobs are never deleted: use job_kill first only when stopping is intended, then clear after it reaches a terminal state.",
		approval: "write",
		parameters: Type.Object({
			taskId: Type.Optional(Type.String({ description: "Exact job ID or unique prefix for one finished job" })),
			allFinished: Type.Optional(Type.Boolean({ description: "Must be true to clear every finished job in this session; running jobs remain untouched" })),
		}),
		async execute(_toolCallId, params) {
			guardConflicts();
			if (params.allFinished !== undefined && params.allFinished !== true) {
				throw new Error("allFinished must be true when provided");
			}
			if (Boolean(params.taskId) === Boolean(params.allFinished)) {
				throw new Error("provide exactly one of taskId or allFinished:true");
			}
			const currentSession = owningSessionId();
			if (params.allFinished) {
				const cleared = await supervisor.clearFinished(currentSession);
				return toolResult({ cleared, count: cleared.length, runningJobs: "untouched" });
			}
			const task = await supervisor.clear(params.taskId!, currentSession);
			return { content: [{ type: "text" as const, text: "Finished job cleared." }], details: { count: 1 } };
		},
	});
}
