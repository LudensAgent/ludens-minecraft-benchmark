import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { createRconClient } from "../../src/minecraft-pack/rcon-client.ts";

function packet(id: number, type: number, body: string | Buffer) {
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  const result = Buffer.alloc(bytes.length + 14);
  result.writeInt32LE(bytes.length + 10);
  result.writeInt32LE(id, 4);
  result.writeInt32LE(type, 8);
  bytes.copy(result, 12);
  return result;
}

test("RCON authenticates and serializes commands including fragmented UTF-8 replies", async t => {
  const commands: string[] = [];
  const server = createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4 && buffer.length >= buffer.readInt32LE() + 4) {
        const frame = buffer.subarray(0, buffer.readInt32LE() + 4);
        buffer = buffer.subarray(frame.length);
        const id = frame.readInt32LE(4);
        const type = frame.readInt32LE(8);
        const body = frame.toString("utf8", 12, frame.length - 2);
        if (type === 3) socket.write(packet(body === "secret" ? id : -1, 2, ""));
        if (type === 2) {
          commands.push(body);
          if (body === "single") {
            socket.write(packet(id, 0, "one packet"));
          } else {
            const character = Buffer.from("矿");
            const first = packet(id, 0, character.subarray(0, 1));
            socket.write(first.subarray(0, 8));
            setImmediate(() => socket.write(Buffer.concat([
              first.subarray(8), packet(id, 0, Buffer.concat([character.subarray(1), Buffer.from(body)])),
            ])));
          }
        }
        if (type === 0) socket.write(packet(id, 0, "Unknown request 0"));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const options = { host: "127.0.0.1", port: address.port, timeoutMs: 500 };
  const client = createRconClient({ ...options, password: "secret" });
  const rejected = createRconClient({ ...options, password: "wrong" });
  t.after(async () => {
    await Promise.all([client.close(), rejected.close()]);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await assert.rejects(rejected.connect(), /auth/i);
  await client.connect();
  assert.deepEqual(await Promise.all([client.send("first"), client.send("second")]), ["矿first", "矿second"]);
  assert.equal(await client.send("single"), "one packet");
  assert.deepEqual(commands, ["first", "second", "single"]);
});

test("RCON times out stalled authentication and commands and rejects queued work on close", async t => {
  const server = createServer(socket => {
    socket.on("data", frame => {
      if (frame.length >= 14 && frame.readInt32LE(8) === 3 && frame.toString("utf8", 12, frame.length - 2) === "secret") {
        socket.write(packet(frame.readInt32LE(4), 2, ""));
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const options = { host: "127.0.0.1", port: address.port };
  const stalled = createRconClient({ ...options, password: "silent", timeoutMs: 100 });
  const timed = createRconClient({ ...options, password: "secret", timeoutMs: 100 });
  const interrupted = createRconClient({ ...options, password: "secret", timeoutMs: 1_000 });
  t.after(async () => {
    await Promise.all([stalled.close(), timed.close(), interrupted.close()]);
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  await assert.rejects(stalled.connect(), /authentication timeout/);
  await timed.connect();
  await assert.rejects(timed.send("stalled"), /command timeout/);
  await interrupted.connect();
  const results = Promise.allSettled([interrupted.send("running"), interrupted.send("queued")]);
  await interrupted.close();
  assert.deepEqual((await results).map(result => result.status), ["rejected", "rejected"]);
});
