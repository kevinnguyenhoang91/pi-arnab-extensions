import { Worker } from "node:worker_threads";

export const MAX_SEARCH_PATTERN = 256;
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 30;
const SEARCH_TIMEOUT_MS = 1_000;

type MatchField = "name" | "alias" | "agent_id";
interface SearchableAgent {
	agent_id: string;
	name: string;
	alias?: string;
	teams?: string[];
}

interface SearchMatch {
	index: number;
	fields: MatchField[];
}

type WorkerResult = { matches: SearchMatch[]; truncated: boolean } | { invalid: true };

/** Run the regular expression off the omp event loop. Even short patterns can take exponential time. */
export async function searchAgents(agents: readonly SearchableAgent[], pattern: string, limit = DEFAULT_SEARCH_LIMIT, signal?: AbortSignal) {
	if (typeof pattern !== "string" || !pattern.length || pattern.length > MAX_SEARCH_PATTERN) {
		throw new Error(`pattern must be a nonempty regular expression of at most ${MAX_SEARCH_PATTERN} characters`);
	}
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
		throw new Error(`limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`);
	}
	signal?.throwIfAborted();
	const worker = new Worker(new URL("./search-worker.mjs", import.meta.url), {
		execArgv: [],
		workerData: { pattern, limit, agents: agents.map(({ name, alias, agent_id }) => ({ name, alias, agent_id })) },
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		const result = await new Promise<WorkerResult>((resolve, reject) => {
			timer = setTimeout(() => reject(new Error("Team search timed out. Use a simpler regular expression.")), SEARCH_TIMEOUT_MS);
			abort = () => reject(signal?.reason);
			signal?.addEventListener("abort", abort, { once: true });
			worker.once("message", resolve);
			worker.once("error", reject);
			worker.once("exit", () => reject(new Error("Team search stopped without a result.")));
		});
		if ("invalid" in result) throw new Error("Invalid regular expression. Supply the pattern without /.../ delimiters.");
		return {
			agents: result.matches.map(({ index, fields }) => {
				const agent = agents[index]!;
				return {
					agent_id: agent.agent_id,
					name: agent.name,
					...(agent.alias ? { alias: agent.alias } : {}),
					...(agent.teams?.length ? { teams: agent.teams } : {}),
					matched_fields: fields,
				};
			}),
			truncated: result.truncated,
		};
	} finally {
		clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
		await worker.terminate();
	}
}
