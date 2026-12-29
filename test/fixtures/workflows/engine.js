import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";

class Instance extends RpcTarget {
  /** @type {string} */
  #state;

  /** @param {string} state */
  constructor(state) {
    super();
    this.#state = state;
  }

  status() {
    return { status: this.#state };
  }
}

/** Stands in for a workflow that has an instance in every state. The local engine never says `waiting`. */
export default class extends WorkerEntrypoint {
  /** @param {string} id */
  get(id) {
    return new Instance(id);
  }
}
