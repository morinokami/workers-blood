import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "vite-plus/test";
import { startWorker } from "./harness.js";

const server = await startWorker("test/fixtures/email", "mirror.jsonc");

/**
 * Has the Worker send a mail, and returns its ID, or the reason that there is none.
 * @param {string} path
 */
async function send(path) {
  return (await server.fetch(path)).text();
}

/**
 * Has a mail arrive.
 * @param {string} to
 * @param {string} [headers]
 * @param {string | Uint8Array<ArrayBuffer>} [body]
 */
async function receive(to, headers = "", body = "Hello\r\n") {
  const about = "Subject: =?utf-8?Q?Caf=C3=A9?=\r\nMessage-ID: <1@example.com>\r\n";
  const mail = new Blob([
    `From: Ada <ada@example.com>\r\nTo: ${to}\r\n`,
    about,
    headers,
    "\r\n",
    body,
  ]);
  const result = await server
    .getWorker("email")
    .email({ from: "ada@example.com", to, raw: mail.stream() });
  return { ...result, mail: Buffer.from(await mail.arrayBuffer()) };
}

/**
 * What the Worker put into KV.
 * @param {string} key
 */
async function kept(key) {
  const { KEPT } = /** @type {{ KEPT: KVNamespace }} */ (await server.getWorker("email").getEnv());
  return Buffer.from((await KEPT.get(key, "arrayBuffer")) ?? []);
}

test("sends all parts of a mail", async () => {
  assert.deepEqual(JSON.parse(await send("/full?binding=MIRROR")), {
    from: { email: "shop@example.com", name: 'The "Bücher" shop' },
    to: ["ada@example.com", { email: "grace@example.com", name: "Grace" }],
    cc: ["cc@example.com"],
    bcc: ["bcc@example.com"],
    replyTo: "help@example.com",
    subject: "Fünf Bücher 📚",
    text: "Hello\n",
    html: '<p>Hello <img src="cid:logo">',
    headers: { "x-order": "7 ü", "list-unsubscribe": "<https://example.com>" },
    attachments: [
      {
        filename: "order.bin",
        type: "application/octet-stream",
        content: [0, 255, 10],
        disposition: "attachment",
      },
      {
        filename: "logo.svg",
        type: "image/svg+xml",
        content: [...Buffer.from("<svg/>")],
        disposition: "inline",
        contentId: "logo",
      },
    ],
  });
});

test("leaves out what a mail doesn't have", async () => {
  const nothing = { headers: {}, attachments: [] };
  const text = { from: "shop@example.com", to: ["ada@example.com"], subject: "Hi", text: "Hello" };
  assert.deepEqual(JSON.parse(await send("/simple?binding=MIRROR")), { ...text, ...nothing });
  const path = "/a@example.com";
  const html = { from: path, to: [path], subject: path, html: "<p>Hello" };
  assert.deepEqual(JSON.parse(await send(`${path}?binding=MIRROR`)), { ...html, ...nothing });
});

test("sends what Cloudflare's binding takes", async () => {
  const ids = [await send("/full"), await send("/simple?binding=TEAM&to=team@example.com")];
  const response = await server.fetch("/cdn-cgi/local/explorer/api/local/email/sending");
  const { result } = /** @type {{ result: Record<string, any>[] }} */ (await response.json());
  const [full, simple] = ids.map((id) => result.find(({ messageId }) => messageId === id));
  assert.equal(full?.from, '"The \\"Bücher\\" shop" <shop@example.com>');
  assert.deepEqual(full?.to, ["ada@example.com", '"Grace" <grace@example.com>']);
  assert.deepEqual(
    [full?.cc, full?.bcc, full?.replyTo],
    [["cc@example.com"], ["bcc@example.com"], "help@example.com"],
  );
  assert.deepEqual(
    full?.attachments.map((/** @type {any} */ { disposition, size }) => [disposition, size]),
    [
      ["attachment", 3],
      ["inline", 6],
    ],
  );
  assert.deepEqual([simple?.to, simple?.subject], [["team@example.com"], "Hi"]);
});

test("says why a mail isn't sent", async () => {
  assert.equal(
    await send("/simple?binding=MIRROR&subject=E_RATE_LIMIT_EXCEEDED"),
    "E_RATE_LIMIT_EXCEEDED: not today",
  );
  assert.equal(await send("/simple?binding=TEAM"), "email to ada@example.com not allowed");
  assert.equal(
    await send("/nobody"),
    'TypeError: Email must have at least one recipient in "to", "cc", or "bcc".',
  );
  assert.equal(await send("/header"), "TypeError: Invalid header value.");
  assert.match(
    await send("/simple?binding=NOTHING"),
    /has neither a binding nor an export called NOTHING$/,
  );
});

test("hands over a mail that arrives", async () => {
  const { mail } = await receive("facts@example.com", "Received: by one\r\nReceived: by two\r\n");
  assert.equal(
    (await kept("facts")).toString(),
    `ada@example.com facts@example.com ${mail.length} Headers { entries: [` +
      "(from, Ada <ada@example.com>), (message-id, <1@example.com>), (received, by one, by two), " +
      "(subject, =?utf-8?Q?Caf=C3=A9?=), (to, facts@example.com)] }",
  );
});

test("hands over the whole mail once, as text, bytes or a stream", async () => {
  const { mail } = await receive("text@example.com", "", new Uint8Array([0xc3, 0xbc, 0xff]));
  assert.equal((await kept("text")).toString(), mail.toString());
  assert.match((await kept("text again")).toString(), /TypeError: .*used before/);
  // To KV, and through another server.
  for (const name of ["bytes", "body", "echo"]) {
    const { mail } = await receive(`${name}@example.com`, "", randomBytes(5_000_000));
    // To show a difference would take gigabytes.
    assert.ok(mail.equals(await kept(name)), name);
  }
});

test("forwards a mail", async () => {
  const { outcome, forwards } = await receive("team@example.com");
  assert.equal(outcome, "ok");
  assert.deepEqual(
    forwards.map(({ recipient, headers }) => [recipient, headers]),
    [
      ["ada@example.com", []],
      ["grace@example.com", [["x-score", "0.1 ü"]]],
    ],
  );
});

test("answers a mail", async () => {
  const bot = await receive("bot@example.com");
  assert.equal(bot.replies.length, 1);
  const [{ sender, raw }] = bot.replies;
  assert.equal(sender, "bot@example.com");
  assert.match(
    raw,
    /\r\nTo: ada@example\.com\r\n.*\r\nIn-Reply-To: <1@example\.com>\r\n.*\r\n\r\nI am a bot$/s,
  );

  const shop = await receive("shop@example.com");
  assert.equal(shop.forwards.length, 1);
  const parts = [
    "Reply-To: help@example.com",
    "Subject: Fünf Bücher 📚",
    "x-order: 7 ü",
    "text/plain; charset=utf-8\r\n\r\nHello\n",
    'text/html; charset=utf-8\r\n\r\n<p>Hello <img src="cid:logo">',
    'filename="order.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAP8K',
    "Content-ID: <logo>\r\n\r\nPHN2Zy8+",
  ];
  for (const part of parts) assert.ok(shop.replies[0].raw.includes(part), part);
});

test("refuses a mail", async () => {
  const { outcome, rejectReason } = await receive("nobody@example.com");
  assert.deepEqual([outcome, rejectReason], ["ok", "nobody is nobody@example.com"]);
  const automatic = await receive("bot@example.com", "Auto-Submitted: auto-replied\r\n");
  assert.equal(automatic.rejectReason, "no reply: Original email is not replyable");
});

test("tells whether the handler is done with a mail", async () => {
  const outcomes = [];
  for (const to of ["nothing", "failure", "trap"]) {
    const { outcome, rejectReason, forwards, replies } = await receive(`${to}@example.com`);
    assert.deepEqual([rejectReason, forwards, replies], [undefined, [], []]);
    outcomes.push(outcome);
  }
  assert.deepEqual(outcomes, ["ok", "exception", "exception"]);
});
