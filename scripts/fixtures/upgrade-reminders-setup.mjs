import { mkdir, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os"; import { join } from "node:path";
const home = process.argv[2];
const old = "[T3O_COORDINATOR_V1] header\n\n- First item.\n- A message ending with [T3O_SIGNAL_V1] means x.\n- An ended turn is not finished work.\n\nProject rules:\n- x\n";
const worker = "[T3O_WORKER_V1] header\n\n- Do only your brief.\n\nProject rules:\n- Reply in Turkish.\n";
const projects = [
  { name: "alpha", projectId: "p1", coordinatorThreadId: "c1", libraryPath: "/lib/alpha", repoPath: "/work/alpha" },
  { name: "beta", projectId: "p2", coordinatorThreadId: "c2", libraryPath: null },
];
for (const p of projects) { await mkdir(join(home, "projects", p.name), { recursive: true }); await writeFile(join(home, "projects", p.name, "coordinator.md"), old); }
await writeFile(join(home, "projects", "alpha", "worker.md"), worker);
await writeFile(join(home, "config.json"), JSON.stringify({ version: 1, projects }));
