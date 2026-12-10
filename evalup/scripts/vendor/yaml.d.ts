// Types for yaml.js beside it, the vendored bundle of the same `yaml` version: tsc reads them from node_modules at
// typecheck time only. A .d.ts is erased, so nothing here is imported at run time (tests-ts/vendor_yaml.test.ts).
export * from "yaml";
