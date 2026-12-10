import { z } from "zod";
import type { ZoteroClient } from "../zotero-client.js";

// Full text of a Zotero item, in named variants. Each variant is one entry in
// VARIANTS below: it says whether it is available for a PDF attachment and
// fetches its text. Agents ask for a variant by name, so a new one (another
// converter, a different format) is added here without changing the tool.
//
// Variants today:
//   markdown      Markdown stored as a .md attachment next to the PDF, for
//                 example by a Docling-based converter. Keeps headings, tables
//                 and (on a "full" pass) formulas as LaTeX. See the README for
//                 the frontmatter and status tags this reads.
//   zotero_index  Zotero's own plain text, extracted by the desktop app and
//                 synced to zotero.org. No structure; useful as a fallback.

export const FULLTEXT_TOOL = {
  name: "zotero_fulltext",
  description: [
    "Read the full text of a Zotero item, in one of several variants. Prefer this over zotero_attachments get_text.",
    "Variants: 'markdown' (default: structured Markdown converted with Docling, with headings, tables and, when quality is 'full', formulas as LaTeX; quality 'fast' has no formulas) and 'zotero_index' (Zotero's plain extracted text, no structure).",
    "Actions:",
    "• variants — which variants exist for an item (pass the parent item_key, or a PDF attachment_key). Cheap; call it first if unsure.",
    "• get — fetch text. Defaults to markdown and falls back to zotero_index when no Markdown exists (the response says which variant was used). Long texts are paged: use offset + max_chars, and next_offset tells you where to continue.",
    "zotero_items search/list results carry fulltext.markdown = full | fast | failed | none, based on the converter's status tags.",
  ].join(" "),
} as const;

const VariantName = z.enum(["markdown", "zotero_index"]);

export const FulltextInput = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("variants"),
    item_key: z.string().length(8).optional().describe("Parent item key (the paper)."),
    attachment_key: z.string().length(8).optional().describe("Or a specific PDF attachment key."),
  }),
  z.object({
    action: z.literal("get"),
    item_key: z.string().length(8).optional().describe("Parent item key (the paper). Uses its PDF at pdf_index."),
    attachment_key: z.string().length(8).optional().describe("Or a specific PDF attachment key."),
    pdf_index: z.number().int().min(0).default(0).describe("With item_key: which PDF of the item, if it has several."),
    variant: VariantName.default("markdown").describe("Which full-text variant to return."),
    fallback: z.boolean().default(true).describe("If the requested variant is missing, return the best available one instead."),
    offset: z.number().int().min(0).default(0).describe("Character offset to start from, for paging through long texts."),
    max_chars: z.number().int().min(500).max(200_000).default(100_000).describe("Maximum characters to return in this call."),
  }),
]);

type Pdf = { key: string; filename: string; title: string; parent: string };
type Ctx = { client: ZoteroClient; pdf: Pdf; siblings: any[] };
type Availability = { available: boolean; [k: string]: any };
type Variant = {
  describe: (ctx: Ctx) => Promise<Availability>;
  fetch: (ctx: Ctx) => Promise<{ text: string; meta: Record<string, any> }>;
};

const mdName = (pdfName: string) => (pdfName || "document").replace(/\.pdf$/i, "") + ".md";

function isMarkdown(d: any): boolean {
  return d?.itemType === "attachment" && !d.deleted &&
    (d.contentType === "text/markdown" || String(d.filename ?? "").toLowerCase().endsWith(".md"));
}

// The .md that belongs to this PDF: same file name, or the only .md when the
// item has a single PDF.
function markdownFor(ctx: Ctx): any | undefined {
  const mds = ctx.siblings.filter((s) => isMarkdown(s.data));
  const want = mdName(ctx.pdf.filename).toLowerCase();
  const exact = mds.find((s) => String(s.data.filename ?? "").toLowerCase() === want);
  if (exact) return exact.data;
  const pdfCount = ctx.siblings.filter((s) => s.data?.contentType === "application/pdf").length;
  return pdfCount === 1 && mds.length === 1 ? mds[0].data : undefined;
}

function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n+/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^"(.*)"$/, "$1");
  }
  return { meta, body: text.slice(m[0].length) };
}

const VARIANTS: Record<z.infer<typeof VariantName>, Variant> = {
  markdown: {
    async describe(ctx) {
      const md = markdownFor(ctx);
      if (!md) return { available: false };
      return {
        available: true,
        attachment_key: md.key,
        filename: md.filename,
        added: md.dateAdded,
        modified: md.dateModified,
      };
    },
    async fetch(ctx) {
      const md = markdownFor(ctx);
      if (!md) throw new Error("no Markdown attachment");
      const raw = await ctx.client.getFileText(ctx.client.userPath(`/items/${md.key}/file`));
      const { meta, body } = parseFrontmatter(raw);
      return {
        text: body,
        meta: {
          attachment_key: md.key,
          filename: md.filename,
          quality: meta.pass === "full" ? "full" : meta.pass === "fast" ? "fast" : "unknown",
          formulas: meta.formulas === "true" ? true : meta.formulas === "false" ? false : undefined,
          converter: meta.converter,
          converted: meta.converted,
        },
      };
    },
  },
  zotero_index: {
    async describe(ctx) {
      try {
        const { data } = await ctx.client.get<any>(ctx.client.userPath(`/items/${ctx.pdf.key}/fulltext`));
        const ok = !!data?.content;
        return { available: ok, indexed_pages: data?.indexedPages, total_pages: data?.totalPages };
      } catch (e: any) {
        if (e?.status === 404) return { available: false };
        throw e;
      }
    },
    async fetch(ctx) {
      const { data } = await ctx.client.get<any>(ctx.client.userPath(`/items/${ctx.pdf.key}/fulltext`));
      if (!data?.content) throw new Error("Zotero has no indexed text for this PDF");
      return { text: data.content, meta: { indexed_pages: data.indexedPages, total_pages: data.totalPages } };
    },
  },
};

// Variant names in order of preference for the fallback.
const PREFERENCE: Array<z.infer<typeof VariantName>> = ["markdown", "zotero_index"];

async function resolvePdfs(client: ZoteroClient, input: { item_key?: string; attachment_key?: string }) {
  let parent = input.item_key;
  if (parent) {
    // A PDF stored on its own (no parent item) is passed as item_key too.
    const { data } = await client.get<any>(client.userPath(`/items/${parent}`));
    const d = data?.data ?? {};
    if (d.itemType === "attachment") {
      if (d.parentItem) { input = { attachment_key: d.key }; parent = d.parentItem; }
      else if (d.contentType === "application/pdf") {
        return { parent: d.key, siblings: [], pdfs: [{ key: d.key, filename: d.filename, title: d.title, parent: d.key }] };
      } else throw new Error(`${d.key} is a ${d.contentType || "non-PDF"} attachment, not a PDF`);
    }
  }
  if (!parent) {
    if (!input.attachment_key) throw new Error("pass item_key or attachment_key");
    const { data } = await client.get<any>(client.userPath(`/items/${input.attachment_key}`));
    parent = data?.data?.parentItem;
    if (!parent) throw new Error(`${input.attachment_key} is not an attachment of an item`);
  }
  const { data: kids } = await client.get<any[]>(client.userPath(`/items/${parent}/children`));
  const siblings = (kids ?? []).filter((k: any) => k.data?.itemType === "attachment" && !k.data.deleted);
  let pdfs: Pdf[] = siblings
    .filter((k: any) => k.data.contentType === "application/pdf")
    .map((k: any) => ({ key: k.data.key, filename: k.data.filename, title: k.data.title, parent: parent! }));
  if (input.attachment_key) pdfs = pdfs.filter((p) => p.key === input.attachment_key);
  return { parent, siblings, pdfs };
}

export async function describeVariants(client: ZoteroClient, input: { item_key?: string; attachment_key?: string }) {
  const { parent, siblings, pdfs } = await resolvePdfs(client, input);
  const out = [];
  for (const pdf of pdfs) {
    const variants: Record<string, Availability> = {};
    for (const name of PREFERENCE) variants[name] = await VARIANTS[name].describe({ client, pdf, siblings });
    out.push({ attachment_key: pdf.key, filename: pdf.filename, variants });
  }
  return { item_key: parent, pdf_count: pdfs.length, pdfs: out };
}

export async function handleFulltext(client: ZoteroClient, input: z.infer<typeof FulltextInput>) {
  if (input.action === "variants") return describeVariants(client, input);

  const { parent, siblings, pdfs } = await resolvePdfs(client, input);
  if (pdfs.length === 0) throw new Error(`item ${parent} has no PDF attachment`);
  const pdf = input.attachment_key ? pdfs[0] : pdfs[input.pdf_index];
  if (!pdf) throw new Error(`item ${parent} has ${pdfs.length} PDF(s); pdf_index ${input.pdf_index} is out of range`);
  const ctx: Ctx = { client, pdf, siblings };

  const order = input.fallback
    ? [input.variant, ...PREFERENCE.filter((v) => v !== input.variant)]
    : [input.variant];
  const tried: Record<string, string> = {};
  for (const name of order) {
    try {
      const { text, meta } = await VARIANTS[name].fetch(ctx);
      const slice = text.slice(input.offset, input.offset + input.max_chars);
      const end = input.offset + slice.length;
      return {
        item_key: parent,
        pdf_attachment_key: pdf.key,
        variant: name,
        requested_variant: input.variant,
        ...(name !== input.variant ? { fallback_reason: tried[input.variant] } : {}),
        ...meta,
        total_chars: text.length,
        offset: input.offset,
        chars_returned: slice.length,
        next_offset: end < text.length ? end : null,
        content: slice,
      };
    } catch (e: any) {
      tried[name] = e?.message ?? String(e);
    }
  }
  throw new Error(`no full text available for ${pdf.key}: ${JSON.stringify(tried)}`);
}

// Cheap per-item hint for list/search results, from the converter's docling:* status tags.
export function markdownHint(tags: string[]): "full" | "fast" | "failed" | "none" {
  if (tags.includes("docling:full")) return "full";
  if (tags.includes("docling:fast")) return "fast";
  if (tags.includes("docling:failed")) return "failed";
  return "none";
}
