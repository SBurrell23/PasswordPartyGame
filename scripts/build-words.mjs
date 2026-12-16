// Regenerates src/words.js from eff_large_wordlist.txt.
// Run after editing the word list:  npm run words
import { readFileSync, writeFileSync } from "node:fs";

const words = [
  ...new Set(
    readFileSync(new URL("../eff_large_wordlist.txt", import.meta.url), "utf8")
      .split(/\r?\n/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean)
  ),
];
writeFileSync(
  new URL("../src/words.js", import.meta.url),
  "// Auto-generated from eff_large_wordlist.txt by scripts/build-words.mjs.\n" +
    "// Word list by EFF (CC BY 3.0 US). Do not edit by hand.\n" +
    "export const WORD_LIST = [\n" +
    words.map((w) => JSON.stringify(w)).join(",") +
    "\n];\n"
);
console.log(`src/words.js: ${words.length} words`);
