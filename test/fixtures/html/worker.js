// The Worker, with pages for it that come from JavaScript.

import { env } from "cloudflare:workers";

export * from "./build/index.js";
export { default } from "./build/index.js";

const functions = /** @type {any} */ (globalThis);

/** 3000 paragraphs of the other Worker, if they arrive within a second. */
functions.fetched = () =>
  /** @type {any} */ (env).PAGES.fetch("https://pages/many", { signal: AbortSignal.timeout(1000) });

/** Five paragraphs, of which each uses the memory of the one before as soon as somebody asks for it. */
functions.reused = () => {
  const memory = new TextEncoder().encode("<p>0</p>");
  return new ReadableStream(
    {
      pull(controller) {
        memory[3]++;
        controller.enqueue(memory);
        if (memory[3] === 0x35) controller.close();
      },
    },
    { highWaterMark: 0 },
  );
};
