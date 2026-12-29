import { TeaError } from "./errors.js";
import { inspectJevConfig, type JevConfigStatus } from "./jev/config.js";
import type { JevService } from "./jev/service.js";
import { TeaKernel } from "./kernel.js";
import { ReplManager } from "./repl/manager.js";
import { SessionManager } from "./session.js";

export class TeaServer implements AsyncDisposable {
  readonly sessions: SessionManager;
  readonly kernel: TeaKernel;
  readonly repl: ReplManager;
  private cachedJev: JevService | null = null;
  private loadingJev: Promise<JevService> | null = null;
  private disposePromise: Promise<void> | null = null;

  constructor(options: { sessions?: SessionManager; jevService?: JevService } = {}) {
    this.sessions = options.sessions ?? new SessionManager();
    if (options.jevService) this.cachedJev = options.jevService;
    this.kernel = new TeaKernel({
      sessions: this.sessions,
      hasJevService: () => this.hasJevService(),
      getJevService: () => this.getJevService(),
    });
    this.repl = new ReplManager({ sessions: this.sessions }, this.kernel);
  }

  getJevConfigStatus(env: NodeJS.ProcessEnv = process.env): JevConfigStatus {
    if (this.cachedJev) {
      return { status: "configured", config: this.cachedJev.config };
    }
    return inspectJevConfig(env);
  }

  hasJevService(): boolean {
    return this.getJevConfigStatus().status === "configured";
  }

  /**
   * Lazily imports `./jev/service.js` only when Vision is actually invoked so
   * server startup never pays `@openrouter/sdk`, `@typesafe-ai/sdk`, or `sharp`
   * import/memory overhead.
   */
  async getJevService(): Promise<JevService> {
    if (this.cachedJev) return this.cachedJev;
    if (!this.loadingJev) {
      const status = this.getJevConfigStatus();
      if (status.status !== "configured") {
        throw TeaError.failure(
          "vision_not_configured",
          "Visual localization service is not configured in this server environment.",
        );
      }
      this.loadingJev = import("./jev/service.js")
        .then(({ JevService }) => {
          const svc = new JevService(status.config);
          this.cachedJev = svc;
          return svc;
        })
        .finally(() => {
          this.loadingJev = null;
        });
    }
    return this.loadingJev;
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      // Strict shutdown order: terminate REPL worker before stopping the device session.
      this.disposePromise = (async () => {
        await this.repl.dispose();
        await this.sessions.dispose();
      })();
    }
    return this.disposePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
