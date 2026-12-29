import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { putToSleep, startWorker } from "./harness.js";
import { connect } from "./websocket-client.js";

const server = await startWorker("examples/chat");

test("lets the people in a room talk, also after it slept", async () => {
  const ada = await connect(server, "/rooms/blood?name=Ada");
  assert.equal(await ada.next(), '{"type":"here","names":["Ada"]}');
  const grace = await connect(server, "/rooms/blood?name=Grace%20H.");
  for (const person of [ada, grace])
    assert.equal(await person.next(), '{"type":"here","names":["Ada","Grace H."]}');

  await putToSleep(server.getWorker(), "Room", "blood");
  ada.socket.send('<b>hi</b> "you"');
  for (const person of [ada, grace]) {
    assert.deepEqual(JSON.parse(await person.next()), {
      type: "said",
      name: "Ada",
      text: '<b>hi</b> "you"',
    });
  }

  const alan = await connect(server, "/rooms/other?name=Alan");
  assert.equal(await alan.next(), '{"type":"here","names":["Alan"]}');

  grace.socket.close();
  assert.equal(await ada.next(), '{"type":"here","names":["Ada"]}');
});

test("has a page, and refuses what isn't a member", async () => {
  assert.match(await (await server.fetch("/")).text(), /new WebSocket\(/);
  const nameless = await server.fetch("/rooms/blood");
  assert.deepEqual(
    [nameless.status, await nameless.text()],
    [400, "say who you are, as in ?name=Ada\n"],
  );
  assert.equal((await server.fetch("/rooms/blood?name=Ada")).status, 426);
  assert.equal((await server.fetch("/elsewhere")).status, 404);
});
