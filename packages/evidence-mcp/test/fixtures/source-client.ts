// Test-only preload: resolves the @veraanchor/evidence-client package to its committed source, so that the executable can
// be run from src/ without building the client first. The installed package is qualified separately, without this.
import { registerHooks } from "node:module";

const CLIENT = new URL("../../../evidence-client/src/index.ts", import.meta.url).href;

registerHooks({
  resolve: (specifier, context, next) => (
    specifier === "@veraanchor/evidence-client" ? { url: CLIENT, shortCircuit: true } : next(specifier, context)
  ),
});
