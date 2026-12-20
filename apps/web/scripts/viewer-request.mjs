// Loads infra/cloudfront/web-viewer-request.js (a plain CloudFront Function, not a module) so tests
// and the export check run exactly the code that is deployed.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

export const FUNCTION_PATH = fileURLToPath(new URL("../../../infra/cloudfront/web-viewer-request.js", import.meta.url));

export function loadViewerRequest() {
  const context = vm.createContext({});
  vm.runInContext(`${readFileSync(FUNCTION_PATH, "utf8")}\n;globalThis.__handler = handler;`, context, { filename: FUNCTION_PATH });
  return context.__handler;
}
