/**
 * A call to a function that calls back, such as `storage.transaction(callback)`.
 *
 * Blood can't be called back: its stack is in use while it waits. So it takes turns with JavaScript instead.
 * `next` waits until the callback is called or the whole call is over. When the callback was called, Blood does
 * the work, says with `reply` or `fail` what came of it, and waits for the next turn.
 */
export class Turns {
  /** @type {PromiseWithResolvers<boolean>} */
  #next = Promise.withResolvers();
  /** How to answer the callback that was called last. @type {PromiseWithResolvers<unknown> | undefined} */
  #answer;
  /** Why Blood takes no more turns. @type {Error | undefined} */
  #end;
  /** What came while Blood was still busy with a call: more of them, or the end. @type {(() => void)[]} */
  #waiting = [];
  /** What the callback was called with. @type {any[]} */
  args = [];
  /** What the whole call returned. @type {any} */
  value;

  /** @param {(callback: (...args: any[]) => Promise<any>) => Promise<unknown>} call */
  constructor(call) {
    // Nobody may be waiting when the call fails.
    this.#next.promise.catch(() => {});
    call((...args) => this.#called(args)).then(
      (value) =>
        this.#over(() => {
          this.value = value;
          this.#next.resolve(false);
        }),
      (error) => this.#over(() => this.#next.reject(error)),
    );
  }

  /** Whether the callback was called and waits for its answer. */
  get busy() {
    return this.#answer !== undefined;
  }

  /** Whether the callback was called, rather than the whole call being over. */
  next() {
    return this.#next.promise;
  }

  /** @param {unknown} [value] */
  reply(value) {
    this.#finishTurn()?.resolve(value);
  }

  /** @param {Error} error */
  fail(error) {
    this.#finishTurn()?.reject(error);
  }

  /** Has this call fail, and all that would come, because Blood takes no more turns. @param {Error} error */
  end(error) {
    this.#end = error;
    while (this.busy) this.fail(error);
  }

  /** @param {any[]} args */
  #called(args) {
    if (this.#end) return Promise.reject(this.#end);
    const answer = Promise.withResolvers();
    if (this.#answer) this.#waiting.push(() => this.#start(args, answer));
    else this.#start(args, answer);
    return answer.promise;
  }

  /**
   * @param {any[]} args
   * @param {PromiseWithResolvers<unknown>} answer
   */
  #start(args, answer) {
    this.args = args;
    this.#answer = answer;
    this.#next.resolve(true);
  }

  /**
   * The whole call can be over before Blood has answered, when it has a time limit for example. Then nobody waits
   * for the answer any more, or for those to other calls.
   * @param {() => void} tell
   */
  #over(tell) {
    if (this.#answer) this.#waiting = [tell];
    else tell();
  }

  #finishTurn() {
    const answer = this.#answer;
    if (!answer) return undefined;
    this.#answer = undefined;
    this.#next = Promise.withResolvers();
    this.#next.promise.catch(() => {});
    this.#waiting.shift()?.();
    return answer;
  }
}
