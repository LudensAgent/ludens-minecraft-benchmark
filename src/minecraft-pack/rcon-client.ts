import { createConnection } from "node:net";
import type { Socket } from "node:net";

export interface RconCommandSender {
  send(command: string): Promise<string>;
}

interface PendingRequest {
  readonly id: number;
  readonly markerId?: number;
  readonly chunks: Buffer[];
  readonly finish: (error?: Error, response?: string) => void;
}

function encode(id: number, type: number, body: string): Buffer {
  const payload = Buffer.from(body, "utf8");
  const frame = Buffer.alloc(payload.length + 14);
  frame.writeInt32LE(payload.length + 10);
  frame.writeInt32LE(id, 4);
  frame.writeInt32LE(type, 8);
  payload.copy(frame, 12);
  return frame;
}

export function createRconClient({ host, port, password, timeoutMs = 5_000 }: {
  host: string;
  port: number;
  password: string;
  timeoutMs?: number;
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535
    || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || !password || password.includes("\0")) {
    throw new Error("Invalid RCON connection options");
  }

  let socket: Socket | undefined;
  let connecting: Promise<void> | undefined;
  let pending: PendingRequest | undefined;
  let nextId = 1;
  let queue = Promise.resolve();

  function request(connection: Socket, operation: string, send: (id: number, markerId?: number) => void) {
    const id = nextId;
    nextId = id >= 0x7ffffffd ? 1 : id + 2;
    const markerId = operation === "command" ? id + 1 : undefined;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => connection.destroy(new Error("RCON " + operation + " timeout")), timeoutMs);
      pending = {
        id, markerId, chunks: [],
        finish(error, response = "") {
          clearTimeout(timer);
          pending = undefined;
          if (error) reject(error);
          else resolve(response);
        },
      };
      send(id, markerId);
    });
  }

  function connect(): Promise<void> {
    if (connecting) return connecting;
    const connection = createConnection({ host, port });
    socket = connection;
    let buffer = Buffer.alloc(0);

    connection.on("error", error => {
      if (socket === connection) pending?.finish(error);
    });
    connection.on("close", () => {
      if (socket !== connection) return;
      pending?.finish(new Error("RCON connection closed"));
      socket = undefined;
      connecting = undefined;
    });
    connection.on("data", chunk => {
      if (socket !== connection || connection.destroyed) return;
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readInt32LE(0);
        if (length < 10 || length > 4 * 1024 * 1024) {
          connection.destroy(new Error("Invalid RCON packet length"));
          return;
        }
        const end = length + 4;
        if (buffer.length < end) return;
        if (buffer[end - 1] !== 0 || buffer[end - 2] !== 0) {
          connection.destroy(new Error("Invalid RCON packet terminator"));
          return;
        }
        const id = buffer.readInt32LE(4);
        const type = buffer.readInt32LE(8);
        const body = buffer.subarray(12, end - 2);
        buffer = buffer.subarray(end);
        const active = pending;
        if (!active) continue;
        if (active.markerId === undefined && type === 2) {
          if (id === -1) {
            active.finish(new Error("RCON authentication failed"));
            connection.destroy();
            return;
          }
          if (id === active.id) active.finish();
        } else if (active.markerId !== undefined && type === 0) {
          if (id === active.id) {
            // Send separately once the server has read the command. Its marker reply follows all command chunks.
            if (active.chunks.length === 0) connection.write(encode(active.markerId, 0, ""));
            active.chunks.push(body);
          }
          if (id === active.markerId) active.finish(undefined, Buffer.concat(active.chunks).toString("utf8"));
        }
      }
    });

    connecting = request(connection, "authentication", id => {
      connection.once("connect", () => connection.write(encode(id, 3, password)));
    }).then(() => undefined);
    return connecting;
  }

  return {
    connect,
    send(command: string): Promise<string> {
      const connection = socket;
      const ready = connecting;
      if (!connection || !ready) return Promise.reject(new Error("RCON client is not connected"));
      if (!command || command.includes("\0")) return Promise.reject(new Error("Invalid RCON command"));
      const result = queue.then(async () => {
        await ready;
        if (connection.destroyed || socket !== connection) throw new Error("RCON connection closed");
        return request(connection, "command", id => {
          connection.write(encode(id, 2, command));
        });
      });
      queue = result.then(() => undefined, () => undefined);
      return result;
    },
    async close(): Promise<void> {
      if (!socket) return;
      const connection = socket;
      await new Promise<void>(resolve => {
        connection.once("close", resolve);
        connection.destroy();
      });
      await queue;
    },
  };
}
