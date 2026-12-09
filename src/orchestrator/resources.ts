/**
 * Resources: things an interface has one of per address (a chat's typing indicator, its draft, ...) that several threads
 * may want at once. The orchestrator keeps who holds what (the ledger); the interface only draws the combined state.
 *
 * - shared: on while anyone holds it (a refcount); holders carry no meaningful state.
 * - mux: every holder's state is kept, and the interface renders them together (e.g. one draft block per thread).
 * - exclusive: one holder at a time; the others wait in order and get it when it is returned.
 *
 * A holder returns a resource by release(), and the orchestrator returns everything a thread still holds when its turn
 * ends or it is archived. leaseMs, when given, returns a holding nobody used for that long.
 */

export type ResourcePolicy = "shared" | "mux" | "exclusive";

export type Holding = { readonly holder: string; readonly state: unknown; readonly since: number; readonly used: number };

export type ResourceSpec = {
  readonly policy: ResourcePolicy;
  /** A holding not used for this long is returned on its own. */
  readonly leaseMs?: number;
  /** The holders changed (or one's state did): draw the address's resource from all of them, in acquisition order. Never throws upward. */
  render(address: unknown, holdings: readonly Holding[]): void;
};

/** A thread's handle on one resource at its origin. */
export type ResourceHandle = {
  /** Takes the resource (exclusive: waits its turn). Resolves once held. */
  acquire(state?: unknown): Promise<void>;
  /** Sets this holder's state, taking the resource first when it is free (shared, mux, or an exclusive nobody holds). Returns whether it is held now. */
  use(state?: unknown): boolean;
  /** Returns the resource; a waiter queued for an exclusive one gets it. */
  release(): void;
  held(): boolean;
};

/** A host-side lock: exclusive, nothing to draw. */
const HOST_LOCK: ResourceSpec = { policy: "exclusive", render: () => undefined };

type Slot = {
  spec: ResourceSpec;
  address: unknown;
  holdings: (Holding & { timer?: ReturnType<typeof setTimeout> })[];
  waiters: { holder: string; state: unknown; grant: () => void }[];
};

export class ResourceBroker {
  readonly #slots = new Map<string, Slot>();
  readonly #log: (message: string) => void;
  readonly #now: () => number;

  constructor(options: { log?: (message: string) => void; now?: () => number } = {}) {
    this.#log = options.log ?? ((m) => console.error(m));
    this.#now = options.now ?? Date.now;
  }

  static key(iface: string, address: unknown, kind: string): string {
    return `${iface}\u0000${JSON.stringify(address ?? null)}\u0000${kind}`;
  }

  handle(key: string, spec: ResourceSpec, address: unknown, holder: string): ResourceHandle {
    const slot = (): Slot => {
      let s = this.#slots.get(key);
      if (!s) {
        s = { spec, address, holdings: [], waiters: [] };
        this.#slots.set(key, s);
      }
      s.spec = spec; // a hot-reloaded interface brings a new spec
      return s;
    };
    return {
      acquire: (state) => {
        const s = slot();
        if (this.#take(key, s, holder, state)) return Promise.resolve();
        return new Promise<void>((resolve) => s.waiters.push({ holder, state, grant: resolve }));
      },
      use: (state) => this.#take(key, slot(), holder, state),
      release: () => this.#release(key, holder),
      held: () => this.#slots.get(key)?.holdings.some((h) => h.holder === holder) ?? false,
    };
  }

  /**
   * Runs fn holding the host resource name (exclusive, nothing drawn): another holder's lock on the same name waits its
   * turn. For short critical sections inside one tool call (e.g. writing a Jira card); a holder taking a name it already
   * holds runs at once. The lock is returned when fn settles.
   */
  async lock<T>(name: string, holder: string, fn: () => Promise<T>): Promise<T> {
    const key = ResourceBroker.key("host", name, "lock");
    const handle = this.handle(key, HOST_LOCK, name, holder);
    if (handle.held()) return fn();
    await handle.acquire();
    try {
      return await fn();
    } finally {
      handle.release();
    }
  }

  /** Everything holder has, everywhere: returned (and its queued waits dropped). */
  releaseAll(holder: string): void {
    for (const [key, slot] of [...this.#slots]) {
      slot.waiters = slot.waiters.filter((w) => w.holder !== holder);
      if (slot.holdings.some((h) => h.holder === holder)) this.#release(key, holder);
      else if (slot.holdings.length === 0 && slot.waiters.length === 0) this.#slots.delete(key);
    }
  }

  /** The ledger: every held resource with its holders, for the panel and checks. */
  list(): { key: string; policy: ResourcePolicy; holders: string[]; waiting: string[] }[] {
    return [...this.#slots].map(([key, s]) => ({ key, policy: s.spec.policy, holders: s.holdings.map((h) => h.holder), waiting: s.waiters.map((w) => w.holder) }));
  }

  /** Clears every lease timer, drawing nothing (shutdown). */
  stop(): void {
    for (const slot of this.#slots.values()) for (const h of slot.holdings) clearTimeout(h.timer);
    this.#slots.clear();
  }

  #take(key: string, slot: Slot, holder: string, state: unknown): boolean {
    const now = this.#now();
    const i = slot.holdings.findIndex((h) => h.holder === holder);
    const prev = slot.holdings[i];
    if (prev === undefined && slot.spec.policy === "exclusive" && slot.holdings.length > 0) return false;
    clearTimeout(prev?.timer);
    const next: Slot["holdings"][number] = { holder, state, since: prev?.since ?? now, used: now };
    if (slot.spec.leaseMs !== undefined) {
      next.timer = setTimeout(() => {
        this.#log(`resource lease expired: ${holder} on ${key.replaceAll("\u0000", " ")}`);
        this.#release(key, holder);
      }, slot.spec.leaseMs);
      next.timer.unref?.();
    }
    const wasEmpty = slot.holdings.length === 0;
    if (prev === undefined) slot.holdings.push(next);
    else slot.holdings[i] = next;
    // shared: only the first holder changes what is drawn; more holders or a repeat use are no-ops for the interface.
    if (slot.spec.policy !== "shared" || wasEmpty) this.#render(slot);
    return true;
  }

  #release(key: string, holder: string): void {
    const slot = this.#slots.get(key);
    if (!slot) return;
    const i = slot.holdings.findIndex((h) => h.holder === holder);
    if (i < 0) return;
    clearTimeout(slot.holdings[i]?.timer);
    slot.holdings.splice(i, 1);
    // exclusive: the next waiter in order takes it over.
    const next = slot.spec.policy === "exclusive" ? slot.waiters.shift() : undefined;
    if (next) {
      this.#take(key, slot, next.holder, next.state);
      next.grant();
      return;
    }
    if (slot.spec.policy !== "shared" || slot.holdings.length === 0) this.#render(slot);
    if (slot.holdings.length === 0 && slot.waiters.length === 0) this.#slots.delete(key);
  }

  #render(slot: Slot): void {
    try {
      slot.spec.render(slot.address, slot.holdings.map(({ holder, state, since, used }) => ({ holder, state, since, used })));
    } catch (error) {
      this.#log(`resource render failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
