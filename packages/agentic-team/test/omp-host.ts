import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

type ExtensionAgentIdentity = ExtensionContext["agent"];

/** `pi.events`: channels shared by every extension in the process. */
export function createEventBus() {
	const channels = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(channel: string, handler: (data: unknown) => void): () => void {
			const handlers = channels.get(channel) ?? new Set();
			channels.set(channel, handlers);
			handlers.add(handler);
			return () => handlers.delete(handler);
		},
		emit(channel: string, data: unknown): void {
			for (const handler of [...(channels.get(channel) ?? [])]) handler(data);
		},
	};
}

const AGENTS: Record<ExtensionAgentIdentity["kind"], ExtensionAgentIdentity> = {
	main: { kind: "main", id: "Main", name: "main", depth: 0 },
	sub: { kind: "sub", id: "0-Task", name: "task", depth: 1, parentId: "Main" },
};

/** The context fields the extension reads from every OMP handler: which agent it serves, and its managed timers.
 * Timers never fire here; tests drive model changes through turn events. */
export function hostContext(kind: ExtensionAgentIdentity["kind"] = "main") {
	return {
		agent: AGENTS[kind],
		setInterval: () => 0,
		setTimeout: () => 0,
		clearTimer() {},
	};
}
