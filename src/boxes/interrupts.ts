export type StopSignal = "SIGINT" | "SIGTERM";

export type SignalSource = {
  on(name: StopSignal, listener: () => void): unknown;
  off(name: StopSignal, listener: () => void): unknown;
};

export const SIGNAL_EXIT: Record<StopSignal, number> = { SIGINT: 130, SIGTERM: 143 };

export class Interrupts {
  first: StopSignal | null = null;
  readonly second: Promise<void>;
  private readonly beforeRun = new AbortController();
  private readonly everything = new AbortController();
  private stopRun: ((signal: StopSignal) => void) | null = null;
  private runStarted = false;
  private markSecond: () => void = () => {};
  private readonly listeners: Record<StopSignal, () => void> = {
    SIGINT: () => this.receive("SIGINT"),
    SIGTERM: () => this.receive("SIGTERM"),
  };

  constructor(private readonly source: SignalSource) {
    this.second = new Promise((resolve) => {
      this.markSecond = resolve;
    });
    source.on("SIGINT", this.listeners.SIGINT);
    source.on("SIGTERM", this.listeners.SIGTERM);
  }

  get beforeRunSignal(): AbortSignal {
    return this.beforeRun.signal;
  }

  get signal(): AbortSignal {
    return this.everything.signal;
  }

  beginRun(): void {
    this.beforeRun.signal.throwIfAborted();
    this.runStarted = true;
  }

  forwardTo(stopRun: (signal: StopSignal) => void): void {
    this.stopRun = stopRun;
    if (this.first) stopRun(this.first);
  }

  endRun(): void {
    this.stopRun = () => this.abandon();
  }

  abandon(): void {
    this.everything.abort(new Error("Interrupted"));
  }

  dispose(): void {
    this.source.off("SIGINT", this.listeners.SIGINT);
    this.source.off("SIGTERM", this.listeners.SIGTERM);
  }

  private receive(name: StopSignal): void {
    if (this.first) {
      this.markSecond();
      return;
    }
    this.first = name;
    if (!this.runStarted) this.beforeRun.abort(new Error("Interrupted"));
    else this.stopRun?.(name);
  }
}
