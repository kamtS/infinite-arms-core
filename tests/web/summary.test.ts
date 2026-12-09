import { describe, expect, it } from "vitest";
import { summarizeCardBody } from "../../web/src/summary";

describe("summarizeCardBody", () => {
  it("strips a heading and returns the first paragraph", () => {
    const markdown = "# What happened\n\nThe export button stalls.\n\n## Expected\n\nIt submits.";
    expect(summarizeCardBody(markdown)).toBe("The export button stalls.");
  });

  it("drops the factory marker, kind, and priority before the paragraph", () => {
    const markdown = [
      "<!-- factory:card=6f40a4ae-a28c-4a1b-925d-894690aff93c -->",
      "Kind: bug",
      "Priority: high",
      "",
      "# What happened",
      "",
      "The download never arrives.",
      "",
      "A second paragraph stays out."
    ].join("\n");
    expect(summarizeCardBody(markdown)).toBe("The download never arrives.");
  });

  it("joins wrapped lines of the first paragraph and ignores later ones", () => {
    const markdown = "The form\nstays blank.\n\nThen the page reloads.";
    expect(summarizeCardBody(markdown)).toBe("The form stays blank.");
  });

  it("removes a comment wrapped around otherwise useful text", () => {
    const markdown = "Before <!-- secret: sk-not-a-real-key --> after the note.\n\nNext paragraph.";
    expect(summarizeCardBody(markdown)).toBe("Before after the note.");
  });

  it("returns an empty string when only markers and headings remain", () => {
    expect(summarizeCardBody("<!-- factory:card=abc -->\nKind: feature\n# Title\n")).toBe("");
    expect(summarizeCardBody("   \n\n")).toBe("");
  });

  it("keeps a sentence that merely mentions kind without a metadata line", () => {
    expect(summarizeCardBody("The Kind label on the issue is wrong.")).toBe(
      "The Kind label on the issue is wrong."
    );
  });

  it("truncates a long paragraph on a word boundary", () => {
    const text = Array.from({ length: 80 }, () => "alpha").join(" ");
    const out = summarizeCardBody(text);
    expect(out.endsWith("\u2026")).toBe(true);
    expect(out.length).toBeLessThan(text.length);
    expect(out.length).toBeLessThanOrEqual(241);
    expect(out.slice(0, -1).endsWith("alpha")).toBe(true);
  });

  it("truncates an unbroken string without inventing a space", () => {
    const out = summarizeCardBody("a".repeat(500));
    expect(out).toBe(`${"a".repeat(240)}\u2026`);
  });

  it("accepts Windows newlines", () => {
    expect(summarizeCardBody("Kind: chore\r\n\r\nRename the export.\r\n")).toBe("Rename the export.");
  });
});
