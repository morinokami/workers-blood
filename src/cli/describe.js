// Finds out what a compiled Worker handles, by running its `main` the way the runtime does.

import { IMPORT_MODULE, Instance } from "../runtime/instance.js";
import { UserError } from "./error.js";

/**
 * @typedef {import("../runtime/index.js").Handled} Handled
 * @typedef {import("../runtime/index.js").DescribedWorker} DescribedWorker
 */

/** Names that Cloudflare uses itself, so that a call wouldn't get to a method, or an event would. */
const RESERVED = new Set([
  "fetch",
  "connect",
  "dup",
  "then",
  "ctx",
  "env",
  "alarm",
  "scheduled",
  "queue",
  "email",
  "tail",
]);
/** The same for what a stub of a Durable Object has. */
const RESERVED_IN_OBJECTS = new Set(["id", "name"]);

/** Notes what `main` handles, in place of an event. */
export class Listener {
  /** @type {DescribedWorker} */
  described = { handlers: [], methods: [], classes: {} };
  /** The first mistake. Throwing here would only make a call fail in Blood. @type {string | undefined} */
  mistake;

  /**
   * @param {string} kind
   * @param {string} owner
   * @param {string} method
   */
  is(kind, owner, method) {
    const handled = owner ? this.described.classes[owner] : this.described;
    if (kind === "call") {
      const inObject = owner !== "" && this.described.classes[owner].kind === "durableObject";
      // Every object in JavaScript has a `toString`, a `constructor` and so on.
      const isTaken = method in {} || RESERVED.has(method) || method.startsWith("webSocket");
      if (isTaken || (inObject && RESERVED_IN_OBJECTS.has(method))) {
        this.mistake ??= `a method can't have the name ${method}, which means something else in JavaScript or to Cloudflare`;
      }
      this.#add(handled.methods, method, `the method ${method}${owner && ` of ${owner}`}`);
    } else {
      this.#add(handled.handlers, kind, `${kind}${owner && ` for ${owner}`}`);
    }
  }

  /**
   * @param {any} kind
   * @param {string} name
   */
  isClass(kind, name) {
    // With a capital letter, it is neither a reserved word nor one of the names that `index.js` uses itself.
    if (!/^[A-Z]\w*$/.test(name)) {
      this.mistake ??= `${JSON.stringify(name)} can't be the name of a class, which is a capital letter and then letters, digits or _`;
    }
    if (Object.hasOwn(this.described.classes, name))
      this.mistake ??= `\`main\` defines the class ${name} twice`;
    this.described.classes[name] = { kind, handlers: [], methods: [] };
    return this;
  }

  /**
   * @param {string[]} names
   * @param {string} name
   * @param {string} what
   */
  #add(names, name, what) {
    if (names.includes(name)) this.mistake ??= `\`main\` handles ${what} twice`;
    names.push(name);
  }
}

/** For a `main` that belongs to a program next to the Worker. */
export const OTHER_MAIN =
  "If the package is a program too, give the Worker a `main` in another namespace, and build it with " +
  "`--entry app.worker.main`.";

/** For a `main` that isn't one of a Worker yet, such as that of `blood new`. */
const EXAMPLE = `

The \`main\` of a Worker only says who answers. It has no terminal, no files and no arguments,
and no variables either while the Worker is being built:

    pub fn main() {
        provide { workers.Live } {
            workers.on_fetch { _ => workers.Response.text("Hello\\n") }
        }
    }

${OTHER_MAIN}`;

/**
 * @param {Uint8Array<ArrayBuffer>} wasm
 * @returns {DescribedWorker}
 */
export function describe(wasm) {
  // Workers can't compile WebAssembly, and so their types say that nobody can.
  const module = new /** @type {any} */ (WebAssembly.Module)(wasm);
  const foreign = WebAssembly.Module.imports(module).filter(
    (entry) => entry.module !== IMPORT_MODULE,
  );
  if (foreign.some((entry) => entry.module.startsWith("workers-blood/"))) {
    throw new UserError(
      "the Blood package `workers` is for another version of the npm package `workers-blood` " +
        `(${foreign[0].module}, not ${IMPORT_MODULE})`,
    );
  }
  if (foreign.length > 0) {
    const list = foreign.map((entry) => `${entry.module}.${entry.name}`).join(", ");
    throw new UserError(`the program imports ${list}, which this runtime doesn't have`);
  }
  const listener = new Listener();
  const { handlers, methods, classes } = listener.described;
  const handlesNothing = () => handlers.length + methods.length + Object.keys(classes).length === 0;
  try {
    Instance.describe(module, listener);
  } catch (error) {
    const hint = handlesNothing() ? EXAMPLE : "";
    throw new UserError(
      `\`main\` failed while telling which events it handles: ${String(error)}${hint}`,
    );
  }
  if (listener.mistake) throw new UserError(listener.mistake);
  if (handlesNothing()) {
    throw new UserError(
      `\`main\` handles no event: call \`workers.on_fetch\` in it, inside \`provide { workers.Live }\`. ${OTHER_MAIN}`,
    );
  }
  return listener.described;
}
