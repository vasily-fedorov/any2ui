import type { MarkdownRenderer } from "@a2ui/web_core";

/**
 * A deliberately small Markdown renderer for the basic catalog's `Text`.
 *
 * Without one the catalog logs a warning and prints the raw string, so a model
 * writing `**ready**` would show the asterisks. This escapes every byte of the
 * source before adding tags, which is what makes it safe to hand to
 * `dangerouslySetInnerHTML`-style consumers: no HTML in the string survives.
 */
const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => ESCAPES[character] ?? character);
}

export function renderMarkdown(markdown: string): string {
  const paragraphs = escapeHtml(markdown)
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => {
      const inline = block
        .replace(/`([^`\n]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
        .replace(/(^|\s)\*([^*\n]+)\*/g, "$1<em>$2</em>")
        .replace(/\n/g, "<br />");
      return `<p>${inline}</p>`;
    });
  return paragraphs.join("\n");
}

export const markdownRenderer: MarkdownRenderer = (markdown) => Promise.resolve(renderMarkdown(markdown));
