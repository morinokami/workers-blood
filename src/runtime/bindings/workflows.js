import { json } from "../json.js";

/** `Workflows.Live` in `pkg/workers/workflows.blood` calls these. */
export const workflows = {
  /**
   * @param {Workflow} workflow
   * @param {unknown} params
   * @param {string} [id]
   */
  async create(workflow, params, id) {
    return [(await workflow.create({ id, params })).id];
  },

  /**
   * @param {Workflow} workflow
   * @param {string} id
   */
  async status(workflow, id) {
    const { status, output, error } = await (await workflow.get(id)).status();
    return [status, json(output), error?.name, error?.message];
  },

  /**
   * @param {Workflow} workflow
   * @param {string} id
   * @param {"pause" | "resume" | "restart" | "terminate"} method
   */
  async control(workflow, id, method) {
    await (await workflow.get(id))[method]();
  },

  /**
   * @param {Workflow} workflow
   * @param {string} id
   * @param {string} type
   * @param {unknown} payload
   */
  async sendEvent(workflow, id, type, payload) {
    await (await workflow.get(id)).sendEvent({ type, payload });
  },
};
