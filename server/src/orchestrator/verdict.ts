const VERDICT_LINE = /^VERDICT:\s*(PASS|FAIL)\s*$/i;

/** The last `VERDICT: PASS|FAIL` line wins. No verdict line means FAIL. */
export function parseVerdict(text: string): "PASS" | "FAIL" {
  let verdict: "PASS" | "FAIL" = "FAIL";
  for (const line of text.split(/\r?\n/)) {
    const match = VERDICT_LINE.exec(line.trim());
    if (match) {
      verdict = match[1]!.toUpperCase() === "PASS" ? "PASS" : "FAIL";
    }
  }
  return verdict;
}
