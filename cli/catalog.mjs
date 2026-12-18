/**
 * The models T3 offers for each provider instance, for init's pick lists. Two sources, read best
 * effort (any failure only leaves a list empty, and init then asks for the name):
 *
 * 1. `orchestrator_capabilities`, T3's MCP tool that lists live provider instances, their models
 *    and effort options. Its output is not documented here, so the reader accepts any object that
 *    names an instance (`instanceId`, or `id` with a `driver`) and holds a model list.
 * 2. `<T3 home>/userdata/model-manifest.json`: `providers[driver].models[{slug, name, status}]`,
 *    with `currentModels[driver]` first (the shape the old Codex bridge read).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const MODEL_LISTS = ["models", "availableModels", "modelOptions", "supportedModels"];
const OFF = new Set(["unavailable", "disabled", "deprecated", "hidden"]);

const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** One model entry as { slug, name }, or null for an unusable or switched-off one. */
export function modelEntry(item) {
  if (typeof item === "string") return text(item) ? { slug: item.trim(), name: item.trim() } : null;
  if (!item || typeof item !== "object") return null;
  if (item.enabled === false || item.available === false || OFF.has(String(item.status ?? "").toLowerCase())) return null;
  const slug = text(item.slug) ?? text(item.model) ?? text(item.id) ?? text(item.value);
  if (!slug) return null;
  return { slug, name: text(item.name) ?? text(item.displayName) ?? text(item.label) ?? slug };
}

function uniqueModels(items, first = []) {
  const seen = new Map();
  for (const slug of first) if (text(slug) && !seen.has(slug.trim())) seen.set(slug.trim(), { slug: slug.trim(), name: slug.trim() });
  for (const item of items) {
    const entry = modelEntry(item);
    if (!entry) continue;
    if (!seen.has(entry.slug) || seen.get(entry.slug).name === entry.slug) seen.set(entry.slug, entry);
  }
  return [...seen.values()];
}

/** instanceId → models, from any shape of `orchestrator_capabilities` that pairs the two. */
export function modelsFromCapabilities(data) {
  const found = new Map();
  const visit = (node, depth, key) => {
    if (depth > 6 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1, null);
      return;
    }
    const id = text(node.instanceId) ?? (text(node.driver) ? text(node.id) : null) ?? (key && MODEL_LISTS.some((list) => Array.isArray(node[list])) ? key : null);
    const list = MODEL_LISTS.map((name) => node[name]).find(Array.isArray);
    if (id && list && node.enabled !== false) {
      const models = uniqueModels(list, Array.isArray(node.currentModels) ? node.currentModels : []);
      if (models.length > 0 && !found.has(id)) found.set(id, models);
    }
    for (const [childKey, child] of Object.entries(node)) if (child && typeof child === "object") visit(child, depth + 1, childKey);
  };
  visit(data, 0, null);
  return found;
}

/** The manifest's models for `driver`, its current models first. */
export function modelsFromManifest(root, driver) {
  const manifest = root?.manifest ?? root;
  if (!manifest || typeof manifest !== "object") return [];
  const entry = manifest.providers?.[driver];
  const list = Array.isArray(entry?.models) ? entry.models : Array.isArray(entry) ? entry : [];
  const current = Array.isArray(manifest.currentModels?.[driver]) ? manifest.currentModels[driver] : [];
  return uniqueModels(list, current);
}

/**
 * Returns `modelsFor(instanceId, driver) => { models, source }`, reading T3 once. `source` is
 * "T3" (live), "manifest" or null when neither lists a model for that instance.
 */
export async function modelCatalog(context) {
  const live = await context
    .t3((call) => call("orchestrator_capabilities", {}))
    .then(modelsFromCapabilities)
    .catch(() => new Map());
  const manifest = await readFile(join(context.t3Home, "userdata", "model-manifest.json"), "utf8")
    .then(JSON.parse)
    .catch(() => null);
  return (instanceId, driver) => {
    const fromLive = live.get(instanceId);
    if (fromLive?.length) return { models: fromLive, source: "T3" };
    const fromManifest = modelsFromManifest(manifest, driver);
    if (fromManifest.length) return { models: fromManifest, source: "manifest" };
    return { models: [], source: null };
  };
}
