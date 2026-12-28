/** started: epoch seconds, exact to about a second. */
export type Proc = { pid: number; ppid: number; pgid: number; started: number; command: string };

/** ps's etime, [[dd-]hh:]mm:ss, in seconds. */
function elapsed(etime: string): number {
  const [clock = "", days = "0"] = etime.split("-").reverse();
  return clock.split(":").reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86_400;
}

export function parsePs(output: string, now: number): Proc[] {
  return output.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:-]+)\s+(.*)$/.exec(line);
    return m === null ? [] : [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: now - elapsed(m[4] ?? ""), command: m[5] ?? "" }];
  });
}
