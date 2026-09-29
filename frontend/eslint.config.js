/**
 * ESLint flat config (JSX only - the project is plain JavaScript by request).
 *
 * The rules that matter here are the React-hooks ones: this app leans on
 * memo/useCallback dependency lists for streaming correctness, so a stale closure
 * is a real bug rather than a style nit. Unused vars are errors because they are
 * always leftovers, and `no-console` allows warn/error so a deliberate diagnostic
 * survives review while a forgotten log does not.
 */
import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";

export default [
  { ignores: ["dist", "coverage", "node_modules"] },
  {
    files: ["**/*.{js,jsx}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.browser, ...globals.es2022 },
      parserOptions: {
        ecmaFeatures: { jsx: true },
        sourceType: "module",
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...js.configs.recommended.rules,
      "react-hooks/rules-of-hooks": "error",
      // Warn, not error: exhaustive-deps is right about correctness but flags the
      // legitimate "run once on mount" cases; those are annotated at the call site.
      "react-hooks/exhaustive-deps": "warn",
      "no-unused-vars": ["error", { args: "after-used", ignoreRestSiblings: true }],
      "no-console": ["warn", { allow: ["warn", "error"] }],
      eqeqeq: ["error", "smart"],
      "prefer-const": "error",
      "no-var": "error",
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    // Tests may reference globals from vitest/jsdom setup.
    files: ["src/**/*.test.{js,jsx}", "src/test/**/*.{js,jsx}", "scripts/**/*.{js,mjs}", "vite.config.js", "eslint.config.js"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: { "no-console": "off" },
  },
];
