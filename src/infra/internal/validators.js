// The functions that check a document against one of the schemas in assets/contracts. Loading ajv and compiling a schema
// takes longer than most of a sync, so the build writes a file with the compiled functions in place of this one
// (src/scripts/build-validators.mjs). This file compiles them when they are needed, for a run from src.
import fs from "node:fs/promises";

const validators = new Map();
let ajv = null;

/** The one place with ajv's settings, so a run from src and the build check the same things in the same words. */
export async function createAjv(options = {}) {
  const { default: Ajv } = await import("ajv");
  return new Ajv({ allErrors: true, strict: false, ...options });
}

async function compileSchema(schemaPath) {
  ajv ??= createAjv();
  return (await ajv).compile(JSON.parse(await fs.readFile(schemaPath, "utf8")));
}

/** Returns ajv's validate function for a schema file: it returns whether a value fits, and leaves `errors` on itself. */
export function loadValidator(schemaPath) {
  if (!validators.has(schemaPath)) {
    validators.set(schemaPath, compileSchema(schemaPath));
  }
  return validators.get(schemaPath);
}
