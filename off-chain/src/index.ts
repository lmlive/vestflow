// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { VestFlow, planStatus } from "vestflow-off-chain";
//
// Node-only helpers (environment, registry file) live behind the
// "vestflow-off-chain/node" subpath so they never reach a browser bundle.
export * from "./plan.js";
export * from "./vestflow.js";
