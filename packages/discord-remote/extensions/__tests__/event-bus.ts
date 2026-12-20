/** Minimal stand-in for OMP's `pi.events` bus: synchronous emit, `on` returns an unsubscribe. */
export interface TestEventBus {
  on(channel: string, handler: (data: any) => unknown): () => void;
  emit(channel: string, data: unknown): void;
  clear(): void;
}

export function createEventBus(): TestEventBus {
  const listeners = new Map<string, Set<(data: any) => unknown>>();
  return {
    on(channel, handler) {
      let handlers = listeners.get(channel);
      if (!handlers) {
        handlers = new Set();
        listeners.set(channel, handlers);
      }
      handlers.add(handler);
      return () => {
        listeners.get(channel)?.delete(handler);
      };
    },
    emit(channel, data) {
      for (const handler of [...(listeners.get(channel) ?? [])]) void handler(data);
    },
    clear() {
      listeners.clear();
    },
  };
}
