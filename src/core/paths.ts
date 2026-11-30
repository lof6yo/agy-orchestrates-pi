import path from "node:path";

/** Return true when `candidatePath` is identical to `rootPath` or lies inside it. */
export function isSameOrSubpath(candidatePath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}
