import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Replace a sidecar after the complete write, keeping permissions of existing regular files. */
export function writeAtomicFile(file: string, content: string): void {
  const existing = lstatSync(file, { throwIfNoEntry: false });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
    // rename replaces a link itself; do not inherit mode bits from a linked target.
    if (existing?.isFile()) chmodSync(tmp, existing.mode & 0o777);
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); }
    catch (cleanupError) { console.warn(`Could not remove temporary sidecar ${tmp}: ${cleanupError}`); }
    throw error;
  }
}
