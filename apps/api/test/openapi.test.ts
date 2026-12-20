// docs/openapi.yaml must list every route the controllers define (regenerate it with
// `node scripts/generate-openapi.cjs` after adding a route to the table there).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // apps/api/test-dist/test
const modules = join(here, "..", "..", "src", "modules");
const spec = readFileSync(join(here, "..", "..", "..", "..", "docs", "openapi.yaml"), "utf8");

function controllerRoutes() {
  const files: string[] = [];
  const walk = (dir: string) => readdirSync(dir, { withFileTypes: true }).forEach((e) => e.isDirectory() ? walk(join(dir, e.name)) : /\.(controller|module)\.ts$/.test(e.name) && files.push(join(dir, e.name)));
  walk(modules);
  const routes: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const controllers = [...source.matchAll(/@Controller\("([^"]*)"\)/g)];
    controllers.forEach((c, i) => {
      const body = source.slice(c.index!, controllers[i + 1]?.index ?? source.length);
      for (const m of body.matchAll(/@(Get|Post|Put|Patch|Delete)\((?:"([^"]*)")?\)/g)) {
        const path = "/" + [c[1], m[2]].filter(Boolean).join("/").replace(/:(\w+)/g, "{$1}");
        routes.push(`${m[1]!.toLowerCase()} ${path}`);
      }
    });
  }
  return routes;
}

/** "method path" pairs documented in the spec. */
function specRoutes() {
  const found = new Set<string>();
  let current = "";
  for (const line of spec.split("\n")) {
    const path = /^ {2}(\/\S*):\s*$/.exec(line);
    if (path) { current = path[1]!; continue; }
    const method = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (method && current) found.add(`${method[1]} ${current}`);
  }
  return found;
}

test("every API route is documented in docs/openapi.yaml, and nothing else", () => {
  const routes = controllerRoutes();
  const documented = specRoutes();
  assert.ok(routes.length > 100, `found ${routes.length} routes`);
  assert.deepEqual(routes.filter((r) => !documented.has(r)), [], "routes missing from docs/openapi.yaml");
  assert.deepEqual([...documented].filter((r) => !routes.includes(r)), [], "documented routes that do not exist");
});
