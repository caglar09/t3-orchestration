/**
 * The model of a `t3_thread_launch`. T3 refuses a `modelSelection` without `model`, and its
 * settings do not name a default per instance, so the default comes from T3's own records: the
 * `defaultModelSelection` of a project and the `modelSelection` of its threads, the project of
 * this folder first. Reading them is best effort: any failure only leaves no default.
 */

const THREAD_PAGE = 50;

/** The model of a T3 modelSelection when it is for `instanceId` (or, written the older way, for its driver). */
export function modelFor(selection, instanceId, driver) {
  if (!selection || typeof selection !== "object" || typeof selection.model !== "string" || !selection.model.trim()) return null;
  const forInstance = selection.instanceId ? selection.instanceId === instanceId : selection.provider === driver;
  return forInstance ? selection.model.trim() : null;
}

/**
 * Returns `find(instanceId, driver) => Promise<string | null>`. T3 is read lazily, once per
 * project, and only as far as a default is still missing.
 */
export function modelFinder(context, projects, firstId) {
  const ordered = [...projects].sort((a, b) => (b?.id === firstId || b?.projectId === firstId) - (a?.id === firstId || a?.projectId === firstId));
  const threads = new Map();
  const threadsOf = async (projectId) => {
    if (!threads.has(projectId)) {
      threads.set(
        projectId,
        context
          .t3((call) => call("t3_thread_list", { projectId, limit: THREAD_PAGE }))
          .then((result) => (Array.isArray(result?.threads) ? result.threads : Array.isArray(result) ? result : []))
          .catch(() => []),
      );
    }
    return threads.get(projectId);
  };
  return async (instanceId, driver) => {
    for (const project of ordered) {
      const fromProject = modelFor(project?.defaultModelSelection, instanceId, driver);
      if (fromProject) return fromProject;
      const projectId = project?.id ?? project?.projectId;
      if (!projectId) continue;
      for (const thread of await threadsOf(projectId)) {
        const fromThread = modelFor(thread?.modelSelection, instanceId, driver);
        if (fromThread) return fromThread;
      }
    }
    return null;
  };
}
