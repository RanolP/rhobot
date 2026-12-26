/** Colours for a code block whose language is named: comments, strings, numbers, keywords, types and calls. By words, not a parse, so one pass serves every language here. */
const WORDS = "abstract as async await break case catch class const continue def default do elif else enum export extends false finally fn for from function if impl implements import in interface is let loop match mod module mut new none not null of or and pass priv private pub public raise readonly return self static struct super switch this throw trait true try type undefined unsafe use var void where while with yield";
const LUMO = "cap decreases ensures proof prop requires unfold";
const SLASH = ["lumo", "ts", "tsx", "typescript", "js", "jsx", "javascript", "rust", "rs", "go", "c", "cpp", "java", "kotlin", "swift", "json", "jsonc", "css"];
const HASH = ["python", "py", "sh", "bash", "zsh", "shell", "nu", "nushell", "yaml", "yml", "toml", "ruby"];

const keywords = new Set(WORDS.split(" "));
const lumo = new Set([...keywords, ...LUMO.split(" ")]);

/** escaped: the code with & < > " already as entities. Only spans are added; a language not known here comes back as it was. */
export function highlight(escaped: string, lang: string): string {
  const l = lang.toLowerCase();
  const comment = SLASH.includes(l) ? "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/" : HASH.includes(l) ? "(?<!\\S)#[^\\n]*" : undefined;
  if (comment === undefined) return escaped;
  const words = l === "lumo" ? lumo : keywords;
  const token = new RegExp(`(${comment})|((&quot;|&#39;|['\`])(?:\\\\.|(?!\\3)[^\\n\\\\])*\\3)|&(?:[a-z]+|#\\d+);|\\b(\\d\\w*(?:\\.\\d\\w*)?)|([A-Za-z_]\\w*)(?=(\\s*\\()?)`, "g");
  return escaped.replace(token, (whole, note?: string, text?: string, _quote?: string, number?: string, word?: string, call?: string) => {
    const kind = note ? "c" : text ? "s" : number ? "n" : !word ? "" : words.has(word) ? "k" : /^[A-Z]/.test(word) || /^[ui](?:8|16|32|64|size)$/.test(word) ? "t" : call ? "f" : "";
    return kind === "" ? whole : `<span class="hl-${kind}">${whole}</span>`;
  });
}

/** A code block as markup, coloured when its language is named. */
export const codeBlock = (escaped: string, lang: string): string => (lang === "" ? `<pre>${escaped}</pre>` : `<pre><code class="language-${lang}">${highlight(escaped, lang)}</code></pre>`);
