// tests-ts/check-test-files.sh accepts a helper because a bare test() in it is a type error, so the test never
// hides in a file no suite imports. That holds only while no declaration in the program types the test globals:
// Bun's (bun-types/test-globals), Jest's (@types/jest), Vitest's (vitest/globals, `let` bindings that
// `globalThis` does not show) or any other. Each name below must not resolve as a bare name: if one does, the
// expect-error directive above it goes unused and `bun run typecheck` fails (#267, Sol's eighth and ninth
// re-checks of #271).
// @ts-expect-error -- test must not be a global
export type No_test = typeof test;
// @ts-expect-error -- it must not be a global
export type No_it = typeof it;
// @ts-expect-error -- describe must not be a global
export type No_describe = typeof describe;
// @ts-expect-error -- xtest must not be a global
export type No_xtest = typeof xtest;
// @ts-expect-error -- xit must not be a global
export type No_xit = typeof xit;
// @ts-expect-error -- xdescribe must not be a global
export type No_xdescribe = typeof xdescribe;
// @ts-expect-error -- fit must not be a global
export type No_fit = typeof fit;
// @ts-expect-error -- fdescribe must not be a global
export type No_fdescribe = typeof fdescribe;
