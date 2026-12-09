// Helpers the app page loads as classic scripts before the bundle (confirm-client.ts, surface-client.ts).
declare function toast(text: string, tone?: "ok" | "error"): void;
declare function renderSurface(el: Element): void;
