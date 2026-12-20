// @ts-check
import js from "@eslint/js";
import compat from "eslint-plugin-compat";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules/**", "dist/**"] },
  js.configs.recommended,
  // Built-in API usage against the `node >=22.19.0` browserslist target:
  // flags e.g. Promise.withResolvers before CI's Node 22 job has to.
  compat.configs["flat/recommended"],
  {
    // Type-aware rules for the shipped TypeScript; projectService reuses
    // tsconfig.json. test/*.mjs is plain JS (no type info) — see below.
    files: ["index.ts", "src/**/*.ts"],
    extends: tseslint.configs.recommendedTypeChecked,
    languageOptions: {
      ecmaVersion: 2024,
      globals: { ...globals.node },
      parserOptions: { projectService: true },
    },
    rules: {
      // `_`-prefixed parameters are deliberate: the host APIs and test doubles
      // shape arguments the body does not read.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      // Runtime-boundary casts (`as unknown as AnyToolInfo`) are deliberate and
      // commented at each site; the compiler and the offline suite guard the
      // shapes those casts stand in for.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
  {
    // Plain-JS tests: syntax and compat only, no type-aware rules.
    files: ["test/**/*.mjs", "eslint.config.js"],
    extends: tseslint.configs.recommended,
  },
);
