/**
 * The root of the project.
 *
 * The gate of the write review is one file of the project, so the writer
 * of the gate and the reader of the gate have to mean the same project.
 * The project is the directory that holds the repository, and a path
 * that is not in a repository is its own project.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
/**
 * How many directories the search walks up.
 *
 * The search is bounded: a path that leads nowhere ends at the path it
 * started from.
 */
const MAX_DEPTH = 20;
/**
 * The root of the project of a path.
 *
 * The root is the directory that holds the repository of the path. A
 * path outside of a repository is its own root, so the writer and the
 * reader of the gate still meet in one file.
 */
export function resolveProjectRoot(startPath) {
    let dir = startPath;
    for (let index = 0; index < MAX_DEPTH; index++) {
        if (existsSync(join(dir, ".git")))
            return dir;
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return startPath;
}
//# sourceMappingURL=project-root.js.map