/**
 * A child process that holds one directory's advisory lock until killed.
 *
 * The two tests that prove the advisory lock's contract (a live holder is
 * visible, a killed holder is released by the kernel) both need a holder whose
 * lifetime the test does not own. This helper spawns one: it resolves with the
 * child once the lock is held, and the caller SIGKILLs it to simulate death.
 *
 * Test helper — never imported from src/.
 */

import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MODULE = pathToFileURL(
  join(resolve(dirname(fileURLToPath(import.meta.url)), "../.."), "src/foundation/dir-lock.mjs"),
).href;

/**
 * @param {string} dir the directory whose lock the child should hold
 * @returns {Promise<import("node:child_process").ChildProcess>} resolves when
 *   the child reports the lock held; rejects if it exits or errors first
 */
export function spawnDirLockHolder(dir) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
      import { acquireDirLock } from ${JSON.stringify(MODULE)};
      const lock = acquireDirLock(${JSON.stringify(dir)});
      if (!lock.acquired) { console.log("CHILD-REFUSED"); process.exit(1); }
      console.log("CHILD-HELD");
      setInterval(() => {}, 1000);
      `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  return new Promise((resolveSpawn, rejectSpawn) => {
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("CHILD-HELD")) resolveSpawn(child);
      if (String(chunk).includes("CHILD-REFUSED")) {
        child.kill("SIGKILL");
        rejectSpawn(new Error("the child could not take the lock"));
      }
    });
    child.on("exit", (code) => rejectSpawn(new Error(`holder exited early (exit ${code})`)));
    child.on("error", rejectSpawn);
  });
}
