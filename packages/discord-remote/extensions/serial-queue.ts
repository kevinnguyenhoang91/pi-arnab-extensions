/**
 * Runs a consumer over published values one at a time, in publish order, so
 * Discord messages and activity reports are handled and posted in the order
 * they arrived. A failing consumer is logged and never stops the queue.
 */
export class SerialQueue<T> {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly consumer: (value: T) => void | Promise<void>,
    private readonly label: string,
  ) {}

  /** Resolves once this value has been consumed (or skipped after close). */
  publish(value: T): Promise<void> {
    if (this.closed) return Promise.resolve();
    const run = this.tail.then(async () => {
      if (this.closed) return;
      try {
        await this.consumer(value);
      } catch (error) {
        console.error(`[pi-discord-remote] ${this.label} failed:`, error);
      }
    });
    this.tail = run;
    return run;
  }

  /** Drops queued values and ignores later ones. */
  close(): void {
    this.closed = true;
  }
}
