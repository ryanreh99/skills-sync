import js from "@eslint/js";
import globals from "globals";

// The layers of src/, lowest first. A layer imports from itself and from the layers before it, so no two of them can need
// each other. test/unit/cli.test.mjs checks the files inside a layer for import cycles, which these rules cannot see.
const LAYERS = ["shared", "domain", "infra", "app", "presentation"];

// Printing and exit codes belong to presentation. These files hold whole commands, printing included. Take one off the
// list when its commands return their result, and add none.
const FILES_THAT_PRINT = [
  "agents",
  "config",
  "core",
  "init",
  "inventory",
  "profile-extensions",
  "profile-transfer",
  "upstreams",
  "workspace-manifest"
].map((name) => `src/infra/internal/${name}.js`);

const NO_PRINTING = [
  {
    selector: "MemberExpression[object.name='process'][property.name='exitCode']",
    message: "Return the result, and let a presenter in src/presentation set the exit code."
  },
  {
    selector: "CallExpression[callee.property.name='write'][callee.object.object.name='process'][callee.object.property.name='stdout']",
    message: "Return the result, and let a presenter in src/presentation print it."
  },
  { selector: "CallExpression[callee.object.name='console']", message: "Return the result, and let a presenter in src/presentation print it." }
];

const importsOf = (layers) => `^(?:\\.\\.?/)+(?:${layers.join("|")})/`;

function layerRules(layer) {
  const upper = LAYERS.slice(LAYERS.indexOf(layer) + 1);
  const message = `src/${layer} must not import from ${upper.join(", ")}: they build on it.`;
  const noUpperImports = {
    // A selector ends at the first slash of its pattern, hence the escapes.
    selector: `ImportExpression[source.value=/${importsOf(upper).replaceAll("/", "\\u002F")}/]`,
    message
  };
  return [
    {
      files: [`src/${layer}/**/*.js`],
      rules: {
        "no-restricted-imports": ["error", { patterns: [{ regex: importsOf(upper), message }] }],
        "no-restricted-syntax": ["error", noUpperImports, ...NO_PRINTING]
      }
    },
    {
      files: FILES_THAT_PRINT.filter((file) => file.startsWith(`src/${layer}/`)),
      rules: { "no-restricted-syntax": ["error", noUpperImports] }
    }
  ].filter(({ files }) => files.length > 0);
}

export default [
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "internal/scripts/**",
      ".cache/**",
      ".tui-test/**",
      "workspace/**",
      ".tmp*/**",
      ".claude/**"
    ]
  },
  js.configs.recommended,
  {
    files: ["**/*.{js,mjs}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node
      }
    }
  },
  ...LAYERS.slice(0, -1).flatMap(layerRules)
];
