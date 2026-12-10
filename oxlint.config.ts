// Oxlint with Cloudflare's shared preset, type-aware through tsrs. `pnpm lint` runs it, and `pnpm check` includes it.
// The dashboard in web/ has its own package and TypeScript setup and is not linted yet.
import cloudflare from "@cloudflare/oxlint-config";

// Rules of the preset this repository does not follow. They restate a style the code does not use (braces on every
// branch, `Array<T>`, separate `import type` lines, `catch (error)`), or report correct code here: the service writes
// its log to the console, the server's `useX` functions are not React hooks, and Discord permissions are bigint flags.
const notAdopted = [
  "@nkzw/no-instanceof",
  "curly",
  "import/consistent-type-specifier-style",
  "import/no-namespace",
  "no-console",
  "object-shorthand",
  "oxc/bad-bitwise-operator",
  "quality/no-array-filter-map",
  "quality/no-chained-type-assertions",
  "quality/no-conditional-empty-object-spread",
  "quality/no-known-value-widening",
  "quality/no-object-parameters",
  "quality/no-reflect-get",
  "quality/no-unknown-returns",
  "quality/no-unsafe-dictionary-type",
  "react/rules-of-hooks",
  "typescript/array-type",
  "unicorn/catch-error-name",
  "unicorn/consistent-function-scoping",
  "unicorn/no-hex-escape",
  "unicorn/numeric-separators-style",
  "unicorn/prefer-at",
  "unicorn/prefer-number-properties",
  "unicorn/prefer-single-call",
  "unicorn/prefer-string-raw",
  "unicorn/prefer-string-replace-all",
];

// Rules the code does not pass yet. Each one is turned on in the pull request that fixes what it reports.
const notYetPassing = [
  "array-callback-return",
  "eqeqeq",
  "no-cond-assign",
  "no-control-regex",
  "no-empty",
  "no-promise-executor-return",
  "no-regex-spaces",
  "no-unsafe-finally",
  "no-unsafe-optional-chaining",
  "no-unused-expressions",
  "no-unused-vars",
  "no-useless-assignment",
  "no-useless-escape",
  "oxc/const-comparisons",
  "oxc/no-accumulating-spread",
  "prefer-const",
  "preserve-caught-error",
  "typescript/consistent-type-imports",
  "typescript/no-duplicate-type-constituents",
  "typescript/no-empty-object-type",
  "typescript/no-explicit-any",
  "typescript/no-import-type-side-effects",
  "typescript/no-misused-spread",
  "typescript/no-non-null-assertion",
  "typescript/no-unnecessary-type-assertion",
  "typescript/no-unsafe-argument",
  "typescript/no-unsafe-assignment",
  "typescript/no-unsafe-call",
  "typescript/no-unsafe-member-access",
  "typescript/no-unsafe-return",
  "typescript/no-unsafe-type-assertion",
  "typescript/only-throw-error",
  "typescript/require-array-sort-compare",
  "typescript/switch-exhaustiveness-check",
  "typescript/unbound-method",
  "typescript/use-unknown-in-catch-callback-variable",
  "unicorn/no-useless-promise-resolve-reject",
  "unicorn/no-useless-spread",
  "unicorn/prefer-array-flat-map",
  "unicorn/prefer-array-some",
  "unicorn/prefer-import-meta-properties",
  "unicorn/prefer-native-coercion-functions",
  "unicorn/prefer-optional-catch-binding",
  "unicorn/prefer-set-has",
  "unicorn/prefer-set-size",
  "unicorn/prefer-structured-clone",
  "unicorn/prefer-top-level-await",
];

export default {
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [...(cloudflare.ignorePatterns ?? []), "web/**"],
  // The disable comments in src/activity.ts, src/mirror.ts and src/runner/job-log.ts name rules that are off until they
  // pass; report unused directives again once those are on.
  options: { ...cloudflare.options, reportUnusedDisableDirectives: "off" },
  // An override, because the preset turns some of these on in overrides of its own, which win over `rules`.
  overrides: [
    { files: ["**/*"], rules: Object.fromEntries([...notAdopted, ...notYetPassing].map((rule) => [rule, "off"])) },
    // node:test's runner awaits the promises of its own test() and suite() calls (it() and describe() are the same
    // functions), so test/ need not. The rule stays on there for every other promise.
    {
      files: ["test/**"],
      rules: {
        "typescript/no-floating-promises": ["error", { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["test", "suite"] }] }],
      },
    },
  ],
};
