// A Worker that doesn't wait for the answer of an object.

export default {
  /**
   * @param {Request} request
   * @param {{ BANKS: DurableObjectNamespace }} env
   */
  async fetch(request, { BANKS }) {
    const abort = new AbortController();
    const bank = BANKS.getByName(String(new URL(request.url).searchParams.get("name")));
    bank.fetch(request, { signal: abort.signal }).catch(() => {});
    await scheduler.wait(150);
    abort.abort();
    return new Response("left");
  },
};
