import { TeaError } from "./errors.js";
import { inspectJevConfig, type JevConfigStatus } from "./jev/config.js";
import type { JevService } from "./jev/service.js";
import { TeaKernel } from "./kernel.js";
import { MapCache, type MapRuntimeContext } from "./map/index.js";
import { ReplManager } from "./repl/manager.js";
import { SessionManager } from "./session.js";

export class TeaServer implements AsyncDisposable {
  readonly sessions: SessionManager;
  readonly maps: MapCache;
  readonly kernel: TeaKernel;
  readonly repl: ReplManager;
  clientRoot: string | null = null;
  private cachedJev: JevService | null = null;
  private loadingJev: Promise<JevService> | null = null;
  private disposePromise: Promise<void> | null = null;

  constructor(options: { sessions?: SessionManager; jevService?: JevService } = {}) {
    this.sessions = options.sessions ?? new SessionManager();
    this.maps = new MapCache();
    if (options.jevService) this.cachedJev = options.jevService;
    this.kernel = new TeaKernel({
      sessions: this.sessions,
      maps: this.maps,
      mapContext: () => this.mapContext(),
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

  mapContext(): MapRuntimeContext {
    const active = this.sessions.getActive();
    return {
      activeWorkspace: active?.workspaceDir ?? null,
      clientRoot: this.clientRoot,
      activePlatform: active?.platform ?? null,
      currentForeground: active?.currentPage ?? null,
    };
  }

  dispose(): Promise<void> {
    if (!this.disposePromise) {
      // Strict shutdown order: terminate REPL worker BEFORE stopping device session,
      // then clear cached App Map graphs.
      this.disposePromise = (async () => {
        await this.repl.dispose();
        await this.sessions.dispose();
        this.maps.clear();
      })();
    }
    return this.disposePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
