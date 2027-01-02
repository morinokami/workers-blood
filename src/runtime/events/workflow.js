import { NonRetryableError } from "cloudflare:workflows";
import { describeError } from "../error.js";
import { Event } from "../event.js";
import { hasBigInt, json } from "../json.js";
import { Turns } from "../turns.js";

/** @typedef {import("cloudflare:workers").WorkflowStep} WorkflowStep */
/** @typedef {import("cloudflare:workers").WorkflowStepContext} WorkflowStepContext */

/** How the text of an `Error.non_retryable` in `pkg/workers/workflows.blood` begins. */
const NON_RETRYABLE = /^NonRetryableError: /;
/** How the engine begins what it says itself. */
const ENGINE =
  /^(Aborting engine:|Execution timed out after |(Workflow\w*|NonRetryable|Step)Error: )/;
/**
 * What goes before the failure of a step that begins in the same way. Such a text can come from anywhere, such as the
 * answer of another server, and must not pass for something that the engine says.
 */
const NOT_THE_ENGINE = "StepError: ";

/**
 * Takes an instance of a workflow through the workflow's function: from the start, or once more after a pause, when
 * the engine has the results of the steps that are done.
 * @param {import("../instance.js").Pool} pool
 * @param {import("../event.js").Scope} scope
 * @param {import("cloudflare:workers").WorkflowEvent<unknown>} subject
 * @param {WorkflowStep} step
 */
export async function run(pool, scope, subject, step) {
  const event = new RunEvent(scope, subject, step);
  await pool.run(event);
  return event.output;
}

class RunEvent extends Event {
  #step;
  #stop = new AbortController();
  signal = this.#stop.signal;
  /** @type {unknown} */
  output;
  /** Which attempt at a step Blood is making, as the engine counts them, or 0 outside of a step. */
  attempt = 0;

  /**
   * @param {import("../event.js").Scope} scope
   * @param {import("cloudflare:workers").WorkflowEvent<unknown>} subject
   * @param {WorkflowStep} step
   */
  constructor(scope, { instanceId, timestamp, payload, schedule }, step) {
    super("run", scope, [
      instanceId,
      timestamp,
      json(payload) ?? "null",
      schedule?.cron,
      schedule?.scheduledTime,
    ]);
    this.#step = step;
  }

  /**
   * Waits for the engine. When someone pauses, restarts or terminates the instance, the engine has all its calls
   * fail. Blood could take that for a failure of its own and go on, so it ends right there.
   * @template T
   * @param {Promise<T>} answer
   */
  async #engine(answer) {
    try {
      return await answer;
    } catch (error) {
      const [, message] = describeError(error);
      if (message.startsWith("Aborting engine:")) this.#stop.abort(error);
      throw lasting(message);
    }
  }

  /**
   * @param {string} name
   * @param {number} limit
   * @param {number} delay
   * @param {"constant" | "linear" | "exponential"} backoff
   * @param {number} timeout
   */
  step(name, limit, delay, backoff, timeout) {
    const config = { retries: { limit, delay, backoff }, timeout };
    return new Step(this, (attempt) => this.#engine(this.#step.do(name, config, attempt)));
  }

  /**
   * @param {string} name
   * @param {number} ms
   */
  sleep(name, ms) {
    return this.#engine(this.#step.sleep(name, ms));
  }

  /**
   * @param {string} name
   * @param {Date} date
   */
  sleepUntil(name, date) {
    return this.#engine(this.#step.sleepUntil(name, date));
  }

  /**
   * @param {string} name
   * @param {string} type
   * @param {number} timeout
   */
  async waitForEvent(name, type, timeout) {
    const { payload } = await this.#engine(this.#step.waitForEvent(name, { type, timeout }));
    return json(payload) ?? "null";
  }

  /** @param {unknown} output */
  setOutput(output) {
    // Cloudflare has the whole instance fail because of one, after all of its work is done.
    if (hasBigInt(output)) {
      throw new TypeError(
        "the output of a workflow can't have an integer past 2^53: write it as text",
      );
    }
    this.output = output;
  }

  /**
   * The engine never tries a failed function again. For an error that says so, it has a text that hides the reason.
   * @param {string} message
   */
  fail(message) {
    super.fail(message.replace(NON_RETRYABLE, ""));
  }
}

/**
 * A failure of the engine in the form that it has whenever the function runs. The engine only remembers the text. The
 * first time there is a name too, in the error or before the text, and a function that goes by the name would do
 * something else the next time.
 * @param {string} message
 */
function lasting(message) {
  const text = message.replace(/^(Workflow\w*|NonRetryable)Error: /, "");
  if (text.startsWith(NOT_THE_ENGINE)) return new Error(text.slice(NOT_THE_ENGINE.length));
  const error = new Error(text);
  if (text.startsWith("Execution timed out after ")) error.name = "WorkflowTimeoutError";
  return error;
}

/** A step, whose attempts Blood makes when the engine asks for them. */
class Step {
  #event;
  #turns;
  /** How many attempts the engine has asked for. */
  #asked = 0;

  /**
   * @param {RunEvent} event
   * @param {(attempt: (ctx: WorkflowStepContext) => Promise<any>) => Promise<unknown>} start
   */
  constructor(event, start) {
    this.#event = event;
    this.#turns = new Turns((attempt) =>
      start((ctx) => {
        this.#hurry();
        return attempt(++this.#asked, ctx.attempt);
      }).finally(() => this.#hurry()),
    );
  }

  /** Undefined when there is an attempt to make, and otherwise the result of the step as JSON. */
  async next() {
    // Whatever interrupted the last attempt came too late to do so.
    this.#event.interrupt();
    this.#event.attempt = 0;
    while (await this.#turns.next()) {
      const [asked, attempt] = this.#turns.args;
      if (asked === this.#asked) {
        this.#event.attempt = attempt;
        return undefined;
      }
      this.#turns.fail(new Error("the engine has asked for another attempt since"));
    }
    return json(this.#turns.value) ?? "null";
  }

  /** @param {unknown} result */
  reply(result) {
    this.#turns.reply(result);
  }

  /** @param {string} message */
  fail(message) {
    const why = message.replace(NON_RETRYABLE, "");
    const text = ENGINE.test(why) ? NOT_THE_ENGINE + why : why;
    this.#turns.fail(why === message ? new Error(text) : new NonRetryableError(text));
  }

  /** The engine waits no longer for an attempt that Blood is still busy with, because of the step's timeout. */
  #hurry() {
    if (this.#turns.busy) {
      this.#event.interrupt(
        new DOMException("the attempt took longer than the step's timeout", "TimeoutError"),
      );
    }
  }
}
