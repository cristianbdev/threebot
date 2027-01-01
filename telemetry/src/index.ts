// The entry point has only the Worker itself as an export: the Workers runtime refuses others that aren't handlers,
// such as the constants worker.ts exports for its tests.
export { default } from "./worker.ts";
