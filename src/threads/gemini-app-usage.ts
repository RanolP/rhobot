import { connect } from "node:http2";

/**
 * The Gemini app's own usage report (RobinService/GetUsageInfo, the RPC behind the app's usage screen; read-only, an empty
 * request): per limit pool, the share used and when its window refreshes. Decoded with opencode-gemini-app's own decoder.
 */
export type GeminiAppUsageRow = { label: string; percent: number | null; refreshAt: string | null };

const ORIGIN = "https://robinfrontend-pa.googleapis.com";
const RPC = "/assistant.mobile.robin.RobinService/GetUsageInfo";
const MAX_BYTES = 1 << 20;

type Decoded = { usageRows: { label?: string; providerPercent?: number | null; providerTimestamp?: string | null }[] };

// The package exports only its plugin entry; its decoder sits next to it (src/gateway/quota.mjs), loaded by file URL.
const decoder = async (): Promise<(payload: Buffer) => Decoded> => {
  const entry = import.meta.resolve("opencode-gemini-app");
  const mod = (await import(new URL("../../src/gateway/quota.mjs", entry).href)) as { decodeUsageInfo: (payload: Buffer) => Decoded };
  return mod.decodeUsageInfo;
};

/** One unary gRPC call with an empty message; resolves to the single response message's bytes. */
function call(accessToken: string, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const session = connect(ORIGIN);
    const timer = setTimeout(() => { session.destroy(); reject(new Error("GetUsageInfo timed out")); }, timeoutMs);
    const done = (error: Error | undefined, value?: Buffer) => { clearTimeout(timer); session.close(); if (error) reject(error); else resolve(value!); };
    session.on("error", (e) => done(e));
    const req = session.request({ ":method": "POST", ":path": RPC, authorization: `Bearer ${accessToken}`, "content-type": "application/grpc", te: "trailers", "grpc-timeout": `${timeoutMs}m` });
    let status = 0;
    let grpcStatus: string | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("response", (h) => { status = Number(h[":status"]); grpcStatus ??= h["grpc-status"] as string | undefined; });
    req.on("trailers", (t) => { grpcStatus = t["grpc-status"] as string | undefined; });
    req.on("data", (c: Buffer) => { size += c.length; if (size > MAX_BYTES) { req.close(); done(new Error("GetUsageInfo response too large")); } else chunks.push(c); });
    req.on("error", (e) => done(e));
    req.on("end", () => {
      if (status !== 200 || (grpcStatus !== undefined && grpcStatus !== "0")) return done(new Error(`GetUsageInfo HTTP ${status} grpc ${grpcStatus ?? "?"}`));
      const body = Buffer.concat(chunks);
      if (body.length < 5 || body[0] !== 0) return done(new Error("GetUsageInfo: no uncompressed message"));
      const length = body.readUInt32BE(1);
      if (body.length < 5 + length) return done(new Error("GetUsageInfo: truncated message"));
      done(undefined, body.subarray(5, 5 + length));
    });
    req.end(Buffer.alloc(5)); // gRPC frame: uncompressed, length 0
  });
}

export async function geminiAppUsage(accessToken: string, timeoutMs = 10_000): Promise<GeminiAppUsageRow[]> {
  const [decode, payload] = await Promise.all([decoder(), call(accessToken, timeoutMs)]);
  return decode(payload).usageRows.map((r) => ({ label: r.label ?? "", percent: r.providerPercent ?? null, refreshAt: r.providerTimestamp ?? null }));
}

/**
 * When the limit that stopped a turn lifts: the latest refresh among exhausted pools (≥ 99.5% used). undefined when no
 * reported pool is exhausted with a future refresh, so the caller falls back rather than trusting an unrelated window.
 * insufficient: the app refused because a turn would not fit in what is left (NATIVE_QUOTA_INSUFFICIENT, seen at 91%), so
 * with no pool exhausted the most-used pool is the binding one and its refresh is when the turn fits again.
 */
export function usageResetAt(rows: readonly GeminiAppUsageRow[], now: number, insufficient = false): number | undefined {
  const live = rows.flatMap((r) => { const t = r.refreshAt === null ? NaN : Date.parse(r.refreshAt); return Number.isFinite(t) && t > now ? [{ t, percent: r.percent ?? 0 }] : []; });
  const full = live.filter((r) => r.percent >= 99.5).map((r) => r.t);
  if (full.length > 0) return Math.max(...full);
  if (!insufficient || live.length === 0) return undefined;
  return live.reduce((a, b) => (b.percent > a.percent ? b : a)).t;
}
