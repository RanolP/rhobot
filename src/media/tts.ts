/** Batch text-to-speech over paid provider APIs, for comparing models on one clip set. A set is a directory: clips.json (what to
 *  say) and one directory per provider with its audio and ledger.jsonl (one line per request that may have been billed).
 *  A call works for a bounded time and returns what is left; calling again goes on where it stopped, so a restart costs nothing.
 *  Keys come from the keychain and never reach the agent. */
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { defaultPaths } from "../config/paths.ts";
import { keyringStore } from "../config/secrets.ts";

export const TTS_PROVIDERS = ["elevenlabs", "fish", "gemini", "seed"] as const;
export type TtsProvider = (typeof TTS_PROVIDERS)[number];
export type TtsRule = { key: string; value: string; type: "alias" | "phoneme" };
/** styles: a provider's own wording of the direction, used instead of style. */
export type TtsClip = { name: string; text: string; style?: string | undefined; styles?: Partial<Record<TtsProvider, string>> | undefined; dictionary?: TtsRule[] | undefined };

export const TTS_SECRETS: Record<TtsProvider, string> = { elevenlabs: "elevenlabs-api-key", fish: "fish-api-key", gemini: "gemini-api-key", seed: "byteplus-voice-api-key" };
const MODELS: Record<TtsProvider, string> = { elevenlabs: "eleven_v4", fish: "s3-pro", gemini: "gemini-3.8-flash-tts", seed: "dola-seed-tts-3.0" };

/** Replaces every key at once, the longest key first at each place, as the providers' own alias rules do. */
export function applyAliases(text: string, rules: readonly TtsRule[]): string {
  const sorted = [...rules].sort((a, b) => b.key.length - a.key.length);
  let out = "";
  for (let i = 0; i < text.length; ) {
    const rule = sorted.find((r) => text.startsWith(r.key, i));
    out += rule ? rule.value : text[i];
    i += rule ? rule.key.length : 1;
  }
  return out;
}

export type TtsPlan = {
  text: string;
  style?: string | undefined;
  rules: TtsRule[];
  /** native: the provider's dictionary; substitution: it has none, so the text itself was rewritten. */
  dictionary: "none" | "native" | "substitution";
  /** List price before the request, in USD: an estimate, not the bill. */
  usd: number;
};

/** What a provider is sent for a clip, or why it cannot do it. Only Fish takes phonetic rules for Japanese pitch accent. */
export function planClip(provider: TtsProvider, clip: TtsClip): TtsPlan | { unsupported: string } {
  const rules = clip.dictionary ?? [];
  if (provider !== "fish" && rules.some((r) => r.type === "phoneme")) return { unsupported: `${provider} has no documented phonetic rule for this` };
  const style = clip.styles?.[provider] ?? clip.style;
  const substituted = provider === "gemini" && rules.length > 0;
  const text = substituted ? applyAliases(clip.text, rules) : clip.text;
  // Billed on what is spoken, so the price is taken after the aliases.
  const spoken = applyAliases(clip.text, rules.filter((r) => r.type === "alias"));
  const tagged = style ? `[${style}] ${spoken}` : spoken;
  const usd = {
    elevenlabs: ([...tagged].length * 80) / 1e6,
    fish: (Buffer.byteLength(tagged) * 15) / 1e6,
    // 25 audio tokens a second at $9 per million, on 15 seconds: longer than any single line should be.
    gemini: (15 * 25 * 9) / 1e6,
    // Counted two for every character: Chinese characters are billed as two.
    seed: ([...tagged].length * 2 * 20) / 1e6,
  }[provider];
  return { text, style, rules: substituted ? [] : rules, dictionary: rules.length === 0 ? "none" : substituted ? "substitution" : "native", usd };
}

export type TtsRequest = { url: string; headers: Record<string, string>; body: unknown; ext: "mp3" | "wav" };

/** The HTTP request of one planned clip. dictionaryId: the ElevenLabs dictionary made from its rules beforehand. */
export function ttsRequest(provider: TtsProvider, plan: TtsPlan, voice: string, key: string, seed: number, dictionaryId?: { id: string; version: string }): TtsRequest {
  const inline = plan.style ? `[${plan.style}] ${plan.text}` : plan.text;
  const v = encodeURIComponent(voice);
  switch (provider) {
    case "elevenlabs":
      return {
        url: `https://api.elevenlabs.io/v1/text-to-speech/${v}?output_format=mp3_44100_128`,
        headers: { "xi-api-key": key },
        body: { text: inline, model_id: MODELS.elevenlabs, language_code: "ja", seed, ...(dictionaryId ? { pronunciation_dictionary_locators: [{ pronunciation_dictionary_id: dictionaryId.id, version_id: dictionaryId.version }] } : {}) },
        ext: "mp3",
      };
    case "fish":
      return {
        url: "https://api.fish.audio/v1/tts",
        headers: { authorization: `Bearer ${key}`, model: MODELS.fish },
        body: { text: inline, reference_id: voice, format: "wav", latency: "normal", language: "ja", ...(plan.rules.length > 0 ? { pronunciation_dictionary: [{ items: plan.rules.map((r) => ({ key: r.key, value: r.value, type: r.type })) }] } : {}) },
        ext: "wav",
      };
    case "gemini":
      return {
        url: "https://generativelanguage.googleapis.com/v1beta/interactions",
        headers: { "x-goog-api-key": key },
        body: {
          model: MODELS.gemini,
          input: [{ type: "user_input", content: [{ type: "text", text: plan.text, ...(plan.style ? { annotations: [{ type: "speech_metadata", style: plan.style }] } : {}) }] }],
          response_format: { type: "audio" },
          generation_config: { speech_config: [{ voice }] },
        },
        ext: "wav",
      };
    case "seed":
      return {
        url: `https://voice.ap-southeast-1.bytepluses.com/api/v3/text-to-speech/${v}/streaming`,
        headers: { "x-api-key": key },
        body: {
          text: plan.text,
          model_id: MODELS.seed,
          language_code: "ja",
          output_format: { format: "mp3", sample_rate: 44100, bit_rate: 160000 },
          ...(plan.style ? { voice_settings: { instructions: [plan.style] } } : {}),
          ...(plan.rules.length > 0 ? { pronunciation_dictionary: { tone: plan.rules.map((r) => `${r.key}/${r.value}`) } } : {}),
        },
        ext: "mp3",
      };
  }
}

/** The audio bytes of a 200 answer. Seed streams base64 in JSON lines and Gemini puts it in the last audio step; the other two answer with the file. */
export function audioOf(provider: TtsProvider, bytes: Buffer): Buffer {
  let audio = bytes;
  if (provider === "seed") {
    const events = bytes.toString("utf8").split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as { event?: string; audio?: string; error?: { message?: string } });
    const failed = events.find((e) => e.event === "error");
    if (failed) throw new Error(`seed: ${failed.error?.message ?? "error event"}`);
    if (!events.some((e) => e.event === "final")) throw new Error("seed: the stream ended before its final event");
    audio = Buffer.concat(events.filter((e) => e.event === "audio").map((e) => Buffer.from(e.audio ?? "", "base64")));
  } else if (provider === "gemini") {
    const answer = JSON.parse(bytes.toString("utf8")) as { steps?: { type?: string; content?: { type?: string; data?: string }[] }[] };
    const found = (answer.steps ?? []).filter((s) => s.type === "model_output").flatMap((s) => s.content ?? []).filter((c) => c.type === "audio");
    audio = Buffer.from(found.at(-1)?.data ?? "", "base64");
  }
  if (audio.length < 1000) throw new Error(`${provider}: the answer holds no audio (${audio.length} bytes)`);
  return audio;
}

type Ledger = { file: string; clip: string; take: number; status: "ok" | "error" | "unsupported"; usd: number; dictionary?: string; style?: string | undefined; text?: string; voice?: string; model?: string; seed?: number; ms?: number; error?: string; at: string };

const lines = async (path: string): Promise<Ledger[]> => (existsSync(path) ? (await readFile(path, "utf8")).split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as Ledger) : []);

const setDir = (set: string): string => {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(set)) throw new Error(`set is a short name of a-z, 0-9 and "-": ${set}`);
  return join(defaultPaths().dataDir, "tts", set);
};

const running = new Set<string>();

export type TtsBatchArgs = { set: string; provider?: TtsProvider | undefined; voice?: string | undefined; clips?: TtsClip[] | undefined; only?: string[] | undefined; takes?: number | undefined; approve?: Omit<Budget, "at"> | undefined; seconds?: number | undefined };

/** What the user approved for a set: the estimated spend over all its providers, and which providers. The only source of room to spend. */
type Budget = { usd: number; providers: TtsProvider[]; at: string };
const budgetOf = async (dir: string): Promise<Budget | undefined> => {
  const path = join(dir, "budget.json");
  return existsSync(path) ? (JSON.parse(await readFile(path, "utf8")) as Budget) : undefined;
};
const spentOf = async (dir: string): Promise<number> => {
  let usd = 0;
  for (const p of TTS_PROVIDERS) for (const l of await lines(join(dir, p, "ledger.jsonl"))) usd += l.usd;
  return usd;
};

/** refusal: checks a new or changed budget against what the user said (the intent guard) and returns why it may not stand. It is told of
 *  the other sets' budgets, so a new set name is no way around the total the user approved. */
export type TtsRefusal = (detail: unknown) => Promise<string | undefined>;

async function approveBudget(dir: string, set: string, approve: Omit<Budget, "at">, refusal: TtsRefusal): Promise<void> {
  const root = dirname(dir);
  const others: unknown[] = [];
  for (const name of existsSync(root) ? await readdir(root) : []) {
    if (name === basename(dir)) continue;
    const b = await budgetOf(join(root, name));
    if (b) others.push({ set: name, usd: b.usd, providers: b.providers, spent_usd: await spentOf(join(root, name)), at: b.at });
  }
  const why = await refusal({ what: "유료 음성 합성 API에 쓸 지출 한도를 정한다", set, new_limit_usd: approve.usd, providers: approve.providers, old_limit: await budgetOf(dir), spent_usd: await spentOf(dir), other_sets: others });
  if (why !== undefined) throw new Error(why);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "budget.json"), JSON.stringify({ ...approve, at: new Date().toISOString() }));
}

export async function ttsBatch(a: TtsBatchArgs, io: { refusal: TtsRefusal; fetch?: typeof fetch; secret?: (name: string) => Promise<string | undefined>; dir?: string }): Promise<unknown> {
  const http = io.fetch ?? fetch;
  const secret = io.secret ?? ((name: string) => keyringStore().get(name));
  const dir = io.dir ?? setDir(a.set);
  const clipsFile = join(dir, "clips.json");
  if (a.approve) await approveBudget(dir, a.set, a.approve, io.refusal);
  if (a.clips) {
    const names = new Set(a.clips.map((c) => c.name));
    if (names.size !== a.clips.length) throw new Error("clip names must be unique");
    const kept = existsSync(clipsFile) ? (JSON.parse(await readFile(clipsFile, "utf8")) as TtsClip[]).filter((c) => !names.has(c.name)) : [];
    await mkdir(dir, { recursive: true });
    await writeFile(clipsFile, JSON.stringify([...kept, ...a.clips], null, 1));
  }
  if (!existsSync(clipsFile)) throw new Error(`set ${a.set} has no clips yet: pass clips`);
  const clips = (JSON.parse(await readFile(clipsFile, "utf8")) as TtsClip[]).filter((c) => a.only === undefined || a.only.includes(c.name));
  const budget = await budgetOf(dir);
  if (!a.provider) return { dir, clips: clips.length, budget };
  const provider = a.provider;
  if (!a.voice) throw new Error("give voice to generate");
  if (!budget?.providers.includes(provider)) throw new Error(`the user has approved no spending on ${provider} for set ${a.set}: pass approve {usd, providers} with what they approved`);
  const voice = a.voice;
  const maxUsd = budget.usd;
  if (running.has(dir)) throw new Error(`set ${a.set} is already generating: one call at a time, so the budget holds`);
  running.add(dir);
  try {
    const key = await secret(TTS_SECRETS[provider]);
    if (!key) throw new Error(`no key: ask the user for it with secret_request "${TTS_SECRETS[provider]}"`);
    const out = join(dir, provider);
    await mkdir(out, { recursive: true });
    const ledger = join(out, "ledger.jsonl");
    const done = new Set((await lines(ledger)).filter((l) => l.status !== "error").map((l) => l.file));
    let spent = await spentOf(dir);
    const jobs = clips.flatMap((clip) => Array.from({ length: a.takes ?? 1 }, (_, i) => ({ clip, take: i + 1, file: `${clip.name}_t${i + 1}` }))).filter((j) => !done.has(j.file));
    const record = (l: Omit<Ledger, "at">) => appendFile(ledger, `${JSON.stringify({ ...l, at: new Date().toISOString() })}\n`);
    const until = Date.now() + (a.seconds ?? 90) * 1000;
    const errors: string[] = [];
    let ok = 0, unsupported = 0, stop: string | undefined;
    const dictionaries = new Map<string, Promise<{ id: string; version: string }>>();
    const elevenDictionary = (rules: TtsRule[]) => {
      const name = JSON.stringify(rules);
      let made = dictionaries.get(name);
      if (!made) {
        made = (async () => {
          // word_boundaries off: Japanese has no spaces, so a rule bound to words may never match.
          const res = await http("https://api.elevenlabs.io/v1/pronunciation-dictionaries/add-from-rules", { method: "POST", headers: { "xi-api-key": key, "content-type": "application/json" }, body: JSON.stringify({ name: `rhobot-${a.set}-${dictionaries.size}`, rules: rules.map((r) => ({ type: "alias", string_to_replace: r.key, alias: r.value, word_boundaries: false })) }), signal: AbortSignal.timeout(30_000) });
          if (!res.ok) throw new Error(`dictionary: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
          const d = (await res.json()) as { id: string; version_id: string };
          return { id: d.id, version: d.version_id };
        })();
        dictionaries.set(name, made);
      }
      return made;
    };
    const work = async () => {
      for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
        const back = (why: string) => { jobs.unshift(job as NonNullable<typeof job>); stop ??= why; };
        if (stop !== undefined || Date.now() > until) return back("time");
        const { clip, take, file } = job;
        const plan = planClip(provider, clip);
        if ("unsupported" in plan) {
          await record({ file, clip: clip.name, take, status: "unsupported", usd: 0, error: plan.unsupported });
          unsupported++;
          continue;
        }
        if (spent + plan.usd > maxUsd) return back("budget");
        // Taken before the request: parallel workers must not each see the same room left.
        spent += plan.usd;
        const seed = 1000 + take;
        const base = { file, clip: clip.name, take, dictionary: plan.dictionary, style: plan.style, text: plan.text, voice, model: MODELS[provider], seed };
        const started = Date.now();
        let sent = false;
        try {
          const dictionary = provider === "elevenlabs" && plan.rules.length > 0 ? await elevenDictionary(plan.rules) : undefined;
          const r = ttsRequest(provider, plan, voice, key, seed, dictionary);
          sent = true;
          const res = await http(r.url, { method: "POST", headers: { "content-type": "application/json", ...r.headers }, body: JSON.stringify(r.body), signal: AbortSignal.timeout(90_000) });
          if (!res.ok) {
            sent = false; // refused, not billed
            const text = (await res.text()).slice(0, 400);
            if ([401, 402, 403, 404, 429].includes(res.status)) stop ??= `HTTP ${res.status}`;
            throw new Error(`HTTP ${res.status} ${text}`);
          }
          await writeFile(join(out, `${file}.${r.ext}`), audioOf(provider, Buffer.from(await res.arrayBuffer())));
          await record({ ...base, status: "ok", usd: plan.usd, ms: Date.now() - started });
          ok++;
        } catch (e) {
          if (!sent) spent -= plan.usd;
          const error = (e instanceof Error ? e.message : String(e)).replaceAll(key, "[key]");
          await record({ ...base, status: "error", usd: sent ? plan.usd : 0, ms: Date.now() - started, error });
          errors.push(`${file}: ${error}`);
          if (errors.length >= 5) stop ??= "5 errors";
        }
      }
    };
    await Promise.all(Array.from({ length: 3 }, work));
    return { dir: out, ok, unsupported, failed: errors.length, errors: errors.slice(0, 5), left: jobs.length, ...(stop !== undefined ? { stopped: stop } : {}), estimated_usd_of_set: Number(spent.toFixed(4)) };
  } finally {
    running.delete(dir);
  }
}

export type WavStats = { seconds: number; rate: number; channels: number; peak_db: number; rms_db: number; lead_s: number; tail_s: number; header?: string };

/** Length and level of a 16-bit PCM WAV. lead_s and tail_s: the time before the first and after the last sample above -50 dBFS. */
export function wavStats(wav: Buffer): WavStats {
  if (wav.length < 12 || wav.toString("latin1", 0, 4) !== "RIFF" || wav.toString("latin1", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  let data: Buffer | undefined, header: string | undefined;
  for (let at = 12; at + 8 <= wav.length && data === undefined; ) {
    const id = wav.toString("latin1", at, at + 4), size = wav.readUInt32LE(at + 4), body = at + 8;
    if (id === "fmt ") fmt = { format: wav.readUInt16LE(body), channels: wav.readUInt16LE(body + 2), rate: wav.readUInt32LE(body + 4), bits: wav.readUInt16LE(body + 14) };
    // A streamed WAV carries a placeholder size: what is there counts, and the mismatch is told.
    if (id === "data") {
      data = wav.subarray(body, Math.min(wav.length, body + size));
      if (body + size > wav.length) header = `declares ${size} data bytes, holds ${data.length}`;
    }
    at = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAV without a fmt or data chunk");
  if (fmt.bits !== 16 || (fmt.format !== 1 && fmt.format !== 0xfffe)) throw new Error(`not 16-bit PCM (format ${fmt.format}, ${fmt.bits} bits)`);
  const n = Math.floor(data.length / 2), loud = 32768 * 10 ** (-50 / 20);
  let peak = 0, sum = 0, first = -1, last = -1;
  for (let i = 0; i < n; i++) {
    const v = Math.abs(data.readInt16LE(i * 2));
    if (v > peak) peak = v;
    sum += v * v;
    if (v > loud) { if (first < 0) first = i; last = i; }
  }
  const perSecond = fmt.rate * fmt.channels;
  const round = (x: number) => Number(x.toFixed(2));
  // -120 stands for digital silence, which has no level in dB.
  const db = (x: number) => (x > 0 ? round(Math.max(-120, 20 * Math.log10(x / 32768))) : -120);
  return { seconds: round(n / perSecond), rate: fmt.rate, channels: fmt.channels, peak_db: db(peak), rms_db: db(n > 0 ? Math.sqrt(sum / n) : 0), lead_s: round((first < 0 ? n : first) / perSecond), tail_s: round((first < 0 ? 0 : n - 1 - last) / perSecond), ...(header !== undefined ? { header } : {}) };
}

/** Measures the clips a provider has made. Reads files only: no request, no spending. */
export async function ttsMeasure(set: string, provider: TtsProvider, only?: string[], dir = setDir(set)): Promise<unknown> {
  const out = join(dir, provider);
  const made = (await lines(join(out, "ledger.jsonl"))).filter((l) => l.status === "ok" && (only === undefined || only.includes(l.clip)));
  const files = [];
  for (const l of made) {
    const path = join(out, `${l.file}.wav`);
    try {
      if (!existsSync(path)) throw new Error("no .wav file (only WAV can be measured)");
      files.push({ file: l.file, ...wavStats(await readFile(path)) });
    } catch (e) {
      files.push({ file: l.file, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return { dir: out, files };
}

/** The voices this key can use, so a clone made earlier can be found by name. Gemini's and Seed's preset lists are in their docs. */
export async function ttsVoices(provider: TtsProvider, query: string | undefined): Promise<unknown> {
  const key = await keyringStore().get(TTS_SECRETS[provider]);
  if (!key) throw new Error(`no key: ask the user for it with secret_request "${TTS_SECRETS[provider]}"`);
  const q = encodeURIComponent(query ?? "");
  const [url, headers] = provider === "elevenlabs" ? [`https://api.elevenlabs.io/v2/voices?page_size=50&search=${q}`, { "xi-api-key": key }]
    : provider === "fish" ? [`https://api.fish.audio/model?self=true&page_size=50&title=${q}`, { authorization: `Bearer ${key}` }]
    : provider === "gemini" ? ["https://generativelanguage.googleapis.com/v1beta/voices?pageSize=100", { "x-goog-api-key": key }]
    : [undefined, {}];
  if (url === undefined) return { note: "Seed preset voices: https://docs.byteplus.com/en/docs/byteplusvoice/voicelist-3-0" };
  const res = await fetch(url, { headers: headers as Record<string, string>, signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 400)}`);
  const body = JSON.parse(text) as { voices?: Record<string, unknown>[]; items?: Record<string, unknown>[] };
  return (body.voices ?? body.items ?? []).map((v) => ({ id: v["voice_id"] ?? v["_id"] ?? v["name"] ?? v["id"], name: v["name"] ?? v["title"] ?? v["displayName"], category: v["category"] ?? v["visibility"], description: typeof v["description"] === "string" ? v["description"].slice(0, 160) : undefined }));
}
