// Test-only preload for explorer.ts, the owner-run live check. src/cli.ts runs unmodified with its own network parts; only
// the module it loads at start-up is replaced, by the production composition with exactly one operation on one network
// qualified. Never part of the package, and never loaded by a *.test.ts file except to check its refusals.
import { registerHooks } from "node:module";
import type { Lifecycle } from "../../src/lifecycle.ts";
import { composeCore, serve } from "../../src/serve.ts";
import type { ServeHost } from "../../src/serve.ts";

registerHooks({
  resolve: (specifier, context, next) => (
    specifier === "./serve.ts" && context.parentURL?.endsWith("/src/cli.ts") === true ? { url: import.meta.url, shortCircuit: true } : next(specifier, context)
  ),
});

export function start(host: ServeHost, life: Lifecycle): void {
  const chosen = process.env.LIVE_QUALIFY;
  const on = (network: string, operation: string): boolean => chosen === `${network}.${operation}`;
  const flags = {
    testnet: { search: on("testnet", "search"), resolve: on("testnet", "resolve") },
    mainnet: { search: on("mainnet", "search"), resolve: on("mainnet", "resolve") },
  };
  const made = composeCore(host, flags);
  if (made.ok) serve(made.core, host, life);
  else life.refuse("startup_failed");
}
