/**
 * What t3-orchestration knows about each T3 provider driver, for init's pick lists.
 *
 * The coordinator needs the plugin's reminder and end-of-turn signal, which exist for Claude and
 * Codex here (OpenCode coordinators are set up by switching the thread in T3). The memory thread
 * needs none of the plugin: only T3's own tools in its thread (`schedule_task`, `t3_thread_list`,
 * `t3_thread_read`), a shell for `python3` and file access to the plugin folder and the library.
 * So any enabled instance may run it; only Claude and Codex have been run that way live.
 */

export const COORDINATOR_DRIVERS = ["claudeAgent", "codex"];

export const isCoordinatorDriver = (driver) => COORDINATOR_DRIVERS.includes(driver);

const isOpenCode = (driver) => /opencode/i.test(driver ?? "");

/** `{ tested, hint, note }` for a memory thread on `driver`. `note` is null when tested. */
export function memorySupport(driver) {
  if (isCoordinatorDriver(driver)) return { tested: true, hint: null, note: null };
  const needs =
    "it needs T3's tools in its thread (schedule_task, t3_thread_list, t3_thread_read), python3 in its shell, " +
    "and leave to read the plugin folder and write the library outside the project folder without asking";
  if (isOpenCode(driver)) {
    return {
      tested: false,
      hint: "not yet tried live",
      note: `A memory thread on OpenCode has not been tried live yet: ${needs}. OpenCode names T3's tools with a t3-code-… prefix, which the pass accepts.`,
    };
  }
  return {
    tested: false,
    hint: "untested",
    note: `A memory thread on ${driver || "this provider"} has not been tried: ${needs}.`,
  };
}
