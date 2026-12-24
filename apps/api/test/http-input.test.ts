// Request-body reading: truncated bodies, oversize refusals and the legitimate empty body.
import { Agent, createServer, request as httpRequest, ServerResponse, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { createApp, createEvent, createRouter, eventHandler, toNodeListener } from "h3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_JSON_BODY_BYTES, readObjectBody } from "../server/wiring/http-input.js";

function fakeRequest(headers: Record<string, string>, source: EventEmitter): IncomingMessage {
  return Object.assign(source, { method: "POST", url: "/x", headers }) as unknown as IncomingMessage;
}

function eventFor(req: IncomingMessage) {
  return createEvent(req, new ServerResponse(req));
}

const keepAliveAgent = new Agent({ keepAlive: true });

describe("readObjectBody truncated bodies (fake requests)", () => {
  it("rejects with BODY_INCOMPLETE when the stream closes before end", async () => {
    const source = new EventEmitter();
    const pending = readObjectBody(eventFor(fakeRequest({ "content-length": "10" }, source)));
    source.emit("data", Buffer.from("abc"));
    source.emit("close");
    await expect(pending).rejects.toMatchObject({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
  });

  it("rejects with BODY_INCOMPLETE when the stream errors before end", async () => {
    const source = new EventEmitter();
    const pending = readObjectBody(eventFor(fakeRequest({ "transfer-encoding": "chunked" }, source)));
    source.emit("data", Buffer.from("{"));
    source.emit("error", new Error("aborted"));
    await expect(pending).rejects.toMatchObject({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
  });

  it("rejects with BODY_INCOMPLETE when fewer bytes than content-length arrive before end", async () => {
    const source = new EventEmitter();
    const pending = readObjectBody(eventFor(fakeRequest({ "content-length": "10" }, source)));
    source.emit("data", Buffer.from("abc"));
    source.emit("end");
    await expect(pending).rejects.toMatchObject({ statusCode: 400, statusMessage: "BODY_INCOMPLETE" });
  });

  it("accepts a body whose byte count matches content-length", async () => {
    const source = new EventEmitter();
    const pending = readObjectBody(eventFor(fakeRequest({ "content-length": "7" }, source)));
    source.emit("data", Buffer.from('{"a":1}'));
    source.emit("end");
    await expect(pending).resolves.toEqual({ a: 1 });
  });
});

describe("readObjectBody oversize refusals (fake requests)", () => {
  it("leaves the stream untouched for a declared oversize length and closes after finish", async () => {
    const source = Object.assign(new EventEmitter(), { pause: () => undefined, destroy: () => undefined });
    let destroyed = 0;
    source.destroy = () => {
      destroyed += 1;
    };
    const req = fakeRequest({ "content-length": String(MAX_JSON_BODY_BYTES + 1) }, source);
    const res = new ServerResponse(req);
    await expect(readObjectBody(createEvent(req, res))).rejects.toMatchObject({ statusCode: 413 });
    expect(source.listenerCount("data")).toBe(0);
    expect(res.getHeader("connection")).toBe("close");
    expect(destroyed).toBe(0);
    res.emit("finish");
    expect(destroyed).toBe(1);
  });

  it("pauses, detaches and closes after finish when streamed bytes pass the limit", async () => {
    let paused = 0;
    let destroyed = 0;
    const source = Object.assign(new EventEmitter(), {
      pause: () => {
        paused += 1;
      },
      destroy: () => {
        destroyed += 1;
      },
    });
    const req = fakeRequest({ "transfer-encoding": "chunked" }, source);
    const res = new ServerResponse(req);
    const pending = readObjectBody(createEvent(req, res));
    source.emit("data", Buffer.alloc(MAX_JSON_BODY_BYTES + 1, 0x78));
    await expect(pending).rejects.toMatchObject({ statusCode: 413 });
    expect(paused).toBe(1);
    for (const name of ["data", "end", "error", "close"]) {
      expect(source.listenerCount(name)).toBe(0);
    }
    expect(res.getHeader("connection")).toBe("close");
    res.emit("finish");
    expect(destroyed).toBe(1);
  });
});

describe("request bodies over real HTTP", () => {
  let server: Server;
  let port: number;
  let reached: number;

  beforeEach(async () => {
    reached = 0;
    const app = createApp();
    const router = createRouter();
    router.post(
      "/v1/runs/halt",
      eventHandler(async (event) => {
        const body = await readObjectBody(event);
        reached += 1;
        return { body };
      }),
    );
    app.use(router.handler);
    server = createServer(toNodeListener(app));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    keepAliveAgent.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("answers a legitimate empty body with {} and reaches the handler", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/v1/runs/halt`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ body: {} });
    expect(reached).toBe(1);
  });

  it("leaves the handler un-run when the client ends the socket mid-body", async () => {
    await new Promise<void>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(
          "POST /v1/runs/halt HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{\"a\"",
        );
        socket.end();
      });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve());
      socket.resume();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reached).toBe(0);
  });

  it("leaves the handler un-run when the client destroys the socket mid-body", async () => {
    await new Promise<void>((resolve) => {
      const socket = connect(port, "127.0.0.1", () => {
        socket.write(
          "POST /v1/runs/halt HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 50\r\n\r\n{\"a\"",
          () => socket.destroy(),
        );
      });
      socket.on("error", () => undefined);
      socket.on("close", () => resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reached).toBe(0);
  });

  it("refuses a declared oversize body with 413, Connection: close and a closed socket", async () => {
    const result = await new Promise<{ status: number; connection: string | undefined; socketClosed: boolean }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1/runs/halt",
            agent: keepAliveAgent,
            headers: { "content-type": "application/json", "content-length": String(MAX_JSON_BODY_BYTES + 1) },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              const socket = res.socket;
              if (socket.destroyed) {
                resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, socketClosed: true });
                return;
              }
              socket.once("close", () =>
                resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, socketClosed: true }),
              );
            });
          },
        );
        req.on("error", reject);
        req.write("{}");
      },
    );
    expect(result).toEqual({ status: 413, connection: "close", socketClosed: true });
    expect(reached).toBe(0);
  }, 30_000);

  it("refuses a streamed chunked oversize body with 413, Connection: close and a closed socket", async () => {
    let received: { status: number; connection: string | undefined } | undefined;
    const result = await new Promise<{ status: number; connection: string | undefined; socketClosed: boolean }>(
      (resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/v1/runs/halt",
            agent: keepAliveAgent,
            headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
          },
          (res) => {
            received = { status: res.statusCode ?? 0, connection: res.headers.connection };
            const finish = (): void =>
              resolve({ status: received?.status ?? 0, connection: received?.connection, socketClosed: true });
            res.resume();
            res.on("error", finish);
            res.on("close", finish);
            res.on("end", () => {
              const socket = res.socket;
              if (socket.destroyed) {
                resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, socketClosed: true });
                return;
              }
              socket.once("close", () =>
                resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, socketClosed: true }),
              );
            });
          },
        );
        req.on("error", (error) => {
          // A reset after the response started settles with what was received; one before any response rejects.
          if (received) {
            resolve({ status: received.status, connection: received.connection, socketClosed: true });
            return;
          }
          reject(error);
        });
        req.write(Buffer.alloc(MAX_JSON_BODY_BYTES + 1024, 0x78));
      },
    );
    expect(result).toEqual({ status: 413, connection: "close", socketClosed: true });
    expect(reached).toBe(0);
  }, 30_000);
});

describe("readObjectBody maxBytes", () => {
  const limit = 2 * MAX_JSON_BODY_BYTES;
  const bodyOf = (bytes: number): Buffer =>
    Buffer.from(JSON.stringify({ pad: "x".repeat(bytes - JSON.stringify({ pad: "" }).length) }));
  const read = (bytes: number, options?: { maxBytes: number }) => {
    const source = Object.assign(new EventEmitter(), { pause: () => undefined, destroy: () => undefined });
    const pending = readObjectBody(eventFor(fakeRequest({ "transfer-encoding": "chunked" }, source)), options);
    source.emit("data", bodyOf(bytes));
    source.emit("end");
    return pending;
  };

  it("reads a body of exactly maxBytes and refuses one byte more", async () => {
    await expect(read(limit, { maxBytes: limit })).resolves.toHaveProperty("pad");
    await expect(read(limit + 1, { maxBytes: limit })).rejects.toMatchObject({ statusCode: 413 });
  });

  it("keeps the 64 KiB limit without maxBytes", async () => {
    await expect(read(MAX_JSON_BODY_BYTES + 1)).rejects.toMatchObject({ statusCode: 413 });
  });
});
