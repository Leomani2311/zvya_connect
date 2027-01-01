import { strFromU8, Unzip, UnzipInflate } from "fflate";
import { extractText, getDocumentProxy } from "unpdf";

/**
 * Which uploaded files are accepted, and the text read from them. The type comes from the bytes
 * (the name's extension only tells plain text from Markdown). Office files are zip archives: their
 * entries are checked against size limits before anything is inflated, against zip bombs.
 */
export const FILE_TYPES = {
  pdf: { contentType: "application/pdf", label: "PDF" },
  docx: { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", label: "Word" },
  pptx: { contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", label: "PowerPoint" },
  txt: { contentType: "text/plain; charset=utf-8", label: "Text" },
  md: { contentType: "text/markdown; charset=utf-8", label: "Markdown" },
} as const;
export type FileType = keyof typeof FILE_TYPES;

/** Text kept per file; what AI receives is cut shorter (see knowledge-files.ts). */
export const TEXT_KEEP_CHARS = 100_000;
const ZIP_MAX_ENTRY = 40 * 1024 * 1024;
const ZIP_MAX_TOTAL = 80 * 1024 * 1024;
const PDF_MAX_PAGES = 200;

const isPdf = (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-";
const isZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
function isUtf8Text(b: Buffer) {
  if (b.includes(0)) return false;
  try { new TextDecoder("utf-8", { fatal: true }).decode(b); return true; } catch { return false; }
}

/** The Office kind of a zip, from its entry names, without inflating anything. */
function officeKind(bytes: Buffer): "docx" | "pptx" | null {
  const names = new Set<string>();
  try {
    const unzip = new Unzip((file) => { names.add(file.name); });
    unzip.register(UnzipInflate);
    unzip.push(new Uint8Array(bytes), true);
  } catch { return null; }
  return names.has("word/document.xml") ? "docx" : names.has("ppt/presentation.xml") ? "pptx" : null;
}

/** Detects the type from the bytes; null when it isn't one we accept. */
export function detectType(bytes: Buffer, name: string): FileType | null {
  if (isPdf(bytes)) return "pdf";
  if (isZip(bytes)) return officeKind(bytes);
  if (/\.(txt|md|markdown)$/i.test(name) && isUtf8Text(bytes)) return /\.(md|markdown)$/i.test(name) ? "md" : "txt";
  return null;
}

/**
 * Unpacks only the entries wanted, streaming and counting the real unpacked bytes (the sizes written
 * in a zip can lie), and stops past the limits.
 */
function unzipSome(bytes: Buffer, wanted: (name: string) => boolean): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array[]> = {};
  let total = 0;
  let failure: Error | null = null;
  const unzip = new Unzip((file) => {
    if (!wanted(file.name) || failure) return;
    const chunks: Uint8Array[] = (out[file.name] = []);
    let size = 0;
    file.ondata = (err, chunk) => {
      if (failure) return;
      if (err) { failure = err; return; }
      size += chunk.length; total += chunk.length;
      if (size > ZIP_MAX_ENTRY || total > ZIP_MAX_TOTAL) { failure = new Error("Archive too large when unpacked"); file.terminate(); return; }
      chunks.push(chunk);
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  unzip.push(new Uint8Array(bytes), true);
  if (failure) throw failure;
  return Object.fromEntries(Object.entries(out).map(([k, parts]) => {
    const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0; for (const p of parts) { all.set(p, at); at += p.length; }
    return [k, all];
  }));
}

/** Text from Word or PowerPoint XML: paragraph and slide breaks kept, tags dropped. */
function officeText(bytes: Buffer, kind: "docx" | "pptx"): string {
  const files = unzipSome(bytes, (n) => kind === "docx" ? n === "word/document.xml" : /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const names = Object.keys(files).sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 0) - Number(b.match(/\d+/)?.[0] ?? 0));
  const decode = (xml: string) => xml
    .replace(/<\/(w:p|a:p)>/g, "\n").replace(/<(w:tab|w:br)\b[^>]*\/>/g, " ")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, "&");
  return names.map((n, i) => (kind === "pptx" ? `Slide ${i + 1}\n` : "") + decode(strFromU8(files[n]!))).join("\n\n");
}

async function pdfText(bytes: Buffer): Promise<string> {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const pages = Math.min(pdf.numPages, PDF_MAX_PAGES);
    const { text } = await extractText(pdf, { mergePages: false, pages: Array.from({ length: pages }, (_, i) => i + 1) });
    return text.map((t, i) => `Page ${i + 1}\n${t}`).join("\n\n");
  } finally { await pdf.loadingTask.destroy(); }
}

/** Tidies whitespace and cuts to the kept length. */
export function tidy(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t\u00a0]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, TEXT_KEEP_CHARS);
}

/** The text of a file, or null when it has none (a scanned deck, say). Throws when the file can't be read. */
export async function readText(bytes: Buffer, type: FileType): Promise<string | null> {
  const raw = type === "pdf" ? await pdfText(bytes) : type === "docx" || type === "pptx" ? officeText(bytes, type) : bytes.toString("utf8");
  const text = tidy(raw);
  // Page and slide headings alone are not text.
  return text.replace(/^(Page|Slide) \d+$/gm, "").trim() ? text : null;
}
