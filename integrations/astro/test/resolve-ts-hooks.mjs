// src/ imports its own files with a `.js` extension, because that is what plain Node needs in the
// published build. Node's type-stripping test runner loads src/ directly, where those files are
// still `.ts`, so this hook retries a failed relative `.js` specifier as `.ts`. That lets tests
// import src/index.ts, the real public entry point. An import without an extension still fails.
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (specifier.startsWith('.') && specifier.endsWith('.js')) {
      return nextResolve(specifier.replace(/\.js$/, '.ts'), context);
    }
    throw error;
  }
}
