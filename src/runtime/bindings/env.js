/** `Variables` and `Platform.Live` in `pkg/workers/platform.blood` call these, and so does `Js.env`. */
export const env = {
  /**
   * @param {any} env
   * @param {string} name
   */
  get(env, name) {
    return Object.hasOwn(env, name) ? textOf(env[name]) : undefined;
  },

  /** @param {any} env */
  all(env) {
    const variables = Object.entries(env)
      .map(([name, value]) => [name, textOf(value)])
      .filter(([, text]) => text !== undefined);
    return [variables.length, ...variables.flat()];
  },

  /**
   * A binding, which the arguments already looked up.
   * @param {unknown} binding
   */
  binding(binding) {
    return binding;
  },

  /**
   * One of the Worker's own secrets, which are text, or one of the Secrets Store.
   * @param {any} env
   * @param {string} name
   */
  secret(env, name) {
    const secret = Object.hasOwn(env, name) ? env[name] : undefined;
    if (typeof secret === "string") return secret;
    if (typeof secret?.get === "function") return secret.get();
    throw new ReferenceError(
      `there is no secret called ${name}: set it, or bind one of the Secrets Store to this name`,
    );
  },
};

/**
 * A variable as text. The other bindings aren't variables, and have none.
 * @param {unknown} value
 */
function textOf(value) {
  if (typeof value === "string") return value;
  const isJson =
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) === Object.prototype;
  return isJson ? JSON.stringify(value) : undefined;
}
