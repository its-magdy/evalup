// tests-ts/check-test-files.sh accepts a helper because a bare test() in it is a type error, so the test never
// hides in a file no suite imports. That holds only while no declaration in the program types the test globals:
// Bun's (bun-types/test-globals), Jest's (@types/jest, a `jest` types entry) or any other. This fails
// `bun run typecheck` as soon as one of the names that registers a test is a global (#267, Sol's eighth re-check
// of #271).
type MustBeNever<T extends never> = T;
export type NoTestGlobals = MustBeNever<
  Extract<keyof typeof globalThis, "test" | "it" | "describe" | "xtest" | "xit" | "xdescribe" | "fit" | "fdescribe">
>;
