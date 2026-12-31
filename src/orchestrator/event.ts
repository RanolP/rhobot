/** An interface and, when it needs one, the address inside it (e.g. a Telegram chat id). Must stay JSON-serializable. */
export type InterfaceRef = { readonly interface: string; readonly address?: unknown };

export type Event = {
  readonly id: string;
  /** Open string: new event kinds need no change here. */
  readonly type: string;
  /** Interface or thread handler that emitted it, or an external source such as "stdin". */
  readonly source: string;
  readonly payload: unknown;
  readonly threadId?: string;
  /** Pre-routed: the event goes to this interface without asking the router (the Orchestrator interface asks it for the real one). */
  readonly target?: InterfaceRef;
  readonly createdAt: string;
};

/** What a thread handler hands to ctx.emit, or an interface to submit(); the orchestrator fills id, source and createdAt. */
export type EventInput = {
  /**
   * What the source itself calls this, with the source's name in front ("telegram:12:345:81"): submitted again, it is the same event and
   * is not taken twice. Without one every submit is a new event. No ".": it stands between an event and what handling it made ("<id>.0").
   */
  id?: string;
  type: string;
  payload?: unknown;
  threadId?: string;
  target?: InterfaceRef;
};
