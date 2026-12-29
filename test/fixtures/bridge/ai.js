import { WorkerEntrypoint } from "cloudflare:workers";

let running = 0;
let most = 0;

/** Answers the way the binding of Workers AI does, and tells how many questions it had at once. */
export default class extends WorkerEntrypoint {
  /**
   * @param {string} model
   * @param {{ prompt: string, max_tokens: number, stream?: boolean }} input
   */
  async run(model, { prompt, max_tokens, stream }) {
    if (stream) return new Blob(prompt.split(" ").map((word) => `data: ${word}\n\n`)).stream();
    most = Math.max(most, ++running);
    await scheduler.wait(50);
    running--;
    return { response: `${prompt} ${model} ${max_tokens} ${most}` };
  }
}
