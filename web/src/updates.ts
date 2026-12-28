import { can, Fault, type api as endpoints, type UpdateState } from "./api";
import type { Model } from "./model";

export class Updates {
  private revision = 0;
  private events = 0;
  constructor(
    private m: Model,
    private api: typeof endpoints,
    private draw: () => void,
    private fail: (error: unknown) => void,
  ) {}

  snapshot() {
    const m = this.m;
    m.initialBuild ||= m.data.build_id;
    this.revision++;
    m.updatePending = false;
    m.updateError = "";
    if (!can(m.user, "admin") || m.update?.build_id !== m.data.build_id) m.update = undefined;
    // Read cached state only. Checking the release source is an explicit action.
    if (can(m.user, "admin")) void this.request(() => this.api.updateState(), false);
  }

  changed(state: UpdateState) {
    if (!can(this.m.user, "admin")) return;
    this.events++;
    this.m.updateError = "";
    this.m.update = state;
    this.draw();
  }

  run(action: string) {
    const m = this.m,
      u = m.update;
    if (!can(m.user, "admin") || m.updateBusy) return;
    if (action === "read") return void this.request(() => this.api.updateState());
    if (!u) return;
    if (action === "engine" && u.engine_restart_pending) return void this.request(() => this.api.restartMedia());
    if (!u.source) return;
    if (action === "check" || action === "beta")
      return void this.request(() => this.api.checkUpdate(action === "beta" ? !u.beta : undefined));
    if (action === "install" && u.available) return void this.request(() => this.api.installUpdate());
  }

  private async request(call: () => Promise<UpdateState>, interactive = true) {
    const revision = ++this.revision,
      events = this.events,
      m = this.m;
    if (interactive) {
      m.updatePending = true;
      m.updateError = "";
      this.draw();
    }
    try {
      const state = await call();
      // Progress may already have advanced beyond the HTTP response.
      if (revision === this.revision && events === this.events) m.update = state;
    } catch (error) {
      if (revision !== this.revision) return;
      if (error instanceof Fault && error.code === "unauthorized") return this.fail(error);
      if (!m.update?.error && m.update?.phase !== "restarting")
        m.updateError = error instanceof Fault ? error.message : "请求失败，请重试";
    } finally {
      if (revision === this.revision) {
        m.updatePending = false;
        this.draw();
      }
    }
  }
}
