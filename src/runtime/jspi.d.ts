// JavaScript Promise Integration, which the types of Workers and of Node don't have yet:
// https://github.com/WebAssembly/js-promise-integration

declare namespace WebAssembly {
  /** Makes an export return a promise, so that the code behind it can suspend. */
  const promising: undefined | ((fn: Function) => (...args: unknown[]) => Promise<unknown>);
  /** Makes an import that suspends its caller until the promise it returns settles. */
  const Suspending: undefined | (new (fn: Function) => Function);
}
