// The library (brain/library/): checks that need the whole folder, and reading files for validation.
// Every file has a card "<file>.card.md" next to it; every card has its file; every text extract
// "<name>.extract.txt" is named by a card in the same folder.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { walk, read } from "./brain.ts";
import { classify, isBinaryLibraryFile, type Issue } from "./validate.ts";
import { parseFrontmatter, str } from "./frontmatter.ts";

export function isLibraryPath(path: string): boolean {
  return path.replace(/\\/g, "/").startsWith("brain/library/");
}

/** Content and size of a brain file for validateFile. Binary library files aren't read: they can't be scanned. */
export function readForValidation(root: string, path: string): { content: string; size?: number } {
  const full = join(root, path);
  const size = existsSync(full) ? statSync(full).size : undefined;
  if (isBinaryLibraryFile(path)) return { content: "", size };
  return { content: read(root, path), size };
}

export function checkLibrary(root: string): Issue[] {
  const issues: Issue[] = [];
  const files = walk(join(root, "brain", "library")).map((rel) => `brain/library/${rel}`);
  const present = new Set(files);
  const named = new Set<string>(); // extracts that a card names
  for (const path of files) {
    const kind = classify(path).kind;
    if (kind === "library-card") {
      const target = path.replace(/\.card\.md$/, "");
      if (!present.has(target)) issues.push({ path, message: `card for a file that isn't there (${target.slice(target.lastIndexOf("/") + 1)}); add the file or delete the card` });
      const extract = str(parseFrontmatter(read(root, path)).data, "extract");
      if (extract) {
        const ext = `${path.slice(0, path.lastIndexOf("/") + 1)}${extract}`;
        named.add(ext);
        if (!present.has(ext)) issues.push({ path, message: `names the extract "${extract}", which isn't there` });
      }
    }
  }
  for (const path of files) {
    const kind = classify(path).kind;
    if (kind !== "library-file") continue;
    if (path.endsWith(".extract.txt")) {
      if (!named.has(path)) issues.push({ path, message: "text extract that no card names; add it to the card's \"extract\" field or delete it" });
    } else if (!present.has(`${path}.card.md`)) {
      issues.push({ path, message: `library file without a card; add ${path.slice(path.lastIndexOf("/") + 1)}.card.md next to it (see brain/library/INDEX.md)` });
    }
  }
  return issues;
}

/** Bytes of the given files on disk (missing files count as 0). */
export function totalBytes(root: string, paths: string[]): number {
  let n = 0;
  for (const p of paths) {
    try {
      n += statSync(join(root, p)).size;
    } catch {
      /* deleted */
    }
  }
  return n;
}
