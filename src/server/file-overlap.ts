/** Whether two entries of "ownedFiles" can mean the same file. In doubt they do. */
import path from "node:path";

/** A workspace path in one form; "" stands for the whole workspace. */
function plainEntry(entry: string, root: string): string {
  let file = entry.trim().replace(/\\/g, "/");
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (base && file.toLowerCase().startsWith(`${base.toLowerCase()}/`)) file = file.slice(base.length + 1);
  // A pattern stands for the folder before its first wildcard
  const wildcard = file.search(/[*?{]/);
  if (wildcard >= 0) file = file.slice(0, file.lastIndexOf("/", wildcard) + 1);
  // Lower case: macOS and Windows usually see both spellings as one file
  const plain = path.posix.normalize(file || ".").replace(/\/+$/, "").toLowerCase();
  return plain === "." ? "" : plain;
}

function samePlace(a: string, b: string): boolean {
  return a === "" || b === "" || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** An empty list means the files are unknown, so it overlaps everything. */
export function filesOverlap(a: string[], b: string[], root = ""): boolean {
  if (a.length === 0 || b.length === 0) return true;
  const others = b.map((file) => plainEntry(file, root));
  return a.some((file) => others.some((other) => samePlace(plainEntry(file, root), other)));
}

/** True when the file is one of the owned ones, or inside an owned folder or pattern. */
export function isOwned(file: string, owned: string[], root: string): boolean {
  const target = plainEntry(file, root);
  return owned.some((entry) => {
    const own = plainEntry(entry, root);
    return own === "" || target === own || target.startsWith(`${own}/`);
  });
}
