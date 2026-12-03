/** Instance-owned cancellation, with a small process-wide handoff on Pi /reload. */
const ACTIVE_CONTROLLER = Symbol.for("pi-subagents/poll-abort-controller");
const CHILD_COUNT = Symbol.for("pi-subagents/running-children-count");
const globals: typeof globalThis & {
  [ACTIVE_CONTROLLER]?: AbortController;
  [CHILD_COUNT]?: () => number;
} = globalThis;

export function createModuleLifecycle(active: boolean, childCount: () => number) {
  let controller = new AbortController();
  if (active) {
    const previous = globals[ACTIVE_CONTROLLER];
    globals[ACTIVE_CONTROLLER] = controller;
    globals[CHILD_COUNT] = childCount;
    previous?.abort();
  } else {
    // An installed worktree copy that lost to a parent's explicit -e stays inert.
    controller.abort();
  }
  return {
    get signal(): AbortSignal { return controller.signal; },
    operationSignal(cancel?: AbortSignal): AbortSignal {
      return cancel ? AbortSignal.any([controller.signal, cancel]) : controller.signal;
    },
    startSession(): void {
      // /new etc. reuse the active module. A retired instance cannot rearm itself
      // or overwrite its replacement's global controller.
      if (globals[ACTIVE_CONTROLLER] !== controller || !controller.signal.aborted) return;
      controller = new AbortController();
      globals[ACTIVE_CONTROLLER] = controller;
    },
    endSession(): void { controller.abort(); },
  };
}

/** Children in flight or awaiting delivery; standalone Pi helpers have none. */
export function runningChildrenCount(): number {
  return globals[CHILD_COUNT]?.() ?? 0;
}
