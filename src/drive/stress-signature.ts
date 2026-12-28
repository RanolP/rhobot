/** The message without what differs each time: ids, hashes, home paths, numbers. */
export function stressSignature(text: string): string {
  return text
    .replace(/^event \S+ \([\w.]+\) failed/, "event failed")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{7,64}\b/g, "<id>")
    .replace(/(?:file:\/\/)?\/(?:Users|home|private|tmp)\/\S+/g, "<path>")
    .replace(/\d+/g, "N")
    .slice(0, 160);
}
