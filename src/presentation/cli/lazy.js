// Puts off loading a command's code until the command runs, so that help, --version and a mistyped command stay quick.

/**
 * Async stand-ins for the functions a module exports; the module loads when one of them is first called.
 * const { cmdInit } = lazyFunctions(() => import("../../infra/internal/init.js"));
 */
export function lazyFunctions(load) {
  return new Proxy(
    {},
    {
      get: (_, name) => async (...args) => {
        const loaded = await load();
        return loaded[name](...args);
      }
    }
  );
}
