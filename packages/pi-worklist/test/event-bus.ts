/** The `pi.events` contract: synchronous dispatch, `on` returns an unsubscribe. */
export function eventBus() {
	const handlers = new Map<string, Set<(data: unknown) => void>>();
	return {
		on(channel: string, handler: (data: unknown) => void) {
			const set = handlers.get(channel) ?? new Set();
			handlers.set(channel, set.add(handler));
			return () => void set.delete(handler);
		},
		emit(channel: string, data: unknown) {
			for (const handler of handlers.get(channel) ?? []) handler(data);
		},
	};
}
