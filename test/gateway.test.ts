import { describe, expect, it } from "vitest";
import { DiscordGateway, HELLO_TIMEOUT_MS, INTENTS } from "../src/channels/discord/gateway.js";
import { FakeGatewayServer } from "../src/testing/index.js";

function setup() {
  let time = 1_000_000;
  const clock = { now: () => time };
  const server = new FakeGatewayServer({ id: "42", username: "bot", bot: true }, clock);
  const dispatched: string[] = [];
  const log: string[] = [];
  const gateway = new DiscordGateway({
    token: "fake-token",
    connection: server,
    gatewayUrl: async () => "wss://gateway.discord.test",
    onDispatch: (type) => void dispatched.push(type),
    log: (line) => log.push(line),
    random: () => 0.5,
  });
  server.gateway = gateway;
  const alarm = async () => {
    time = server.alarmAt!;
    await gateway.onAlarm();
    await server.flush();
  };
  return { server, gateway, dispatched, log, alarm, advance: (ms: number) => (time += ms) };
}

describe("DiscordGateway", () => {
  it("identifies with the Message Content intent and gets ready", async () => {
    const { server, gateway } = setup();
    await gateway.ensure();
    await server.flush();
    expect(server.opened).toEqual(["wss://gateway.discord.test/?v=10&encoding=json"]);
    const identify = server.received.find((p) => p.op === 2)!.d as { intents: number; token: string };
    expect(identify.intents & (1 << 15)).toBeTruthy();
    expect(identify.intents).toBe(INTENTS);
    expect(gateway.status).toBe("ready");
    expect(gateway.botId).toBe("42");
    expect(gateway.sessionId).toBe("session-1");
  });

  it("heartbeats on the alarm, with the last sequence", async () => {
    const { server, gateway, alarm } = setup();
    await gateway.ensure();
    await server.flush();
    server.dispatch("MESSAGE_CREATE", {});
    await server.flush();
    await alarm();
    await alarm();
    expect(server.heartbeats()).toBe(2);
    expect(server.received.filter((p) => p.op === 1).map((p) => p.d)).toEqual([2, 2]);
    expect(server.alarmAt).toBeGreaterThan(0);
  });

  it("answers a heartbeat request at once", async () => {
    const { server, gateway } = setup();
    await gateway.ensure();
    await server.flush();
    server.frame({ op: 1 });
    await server.flush();
    expect(server.heartbeats()).toBe(1);
  });

  it("treats a missing ack as a zombie connection and resumes", async () => {
    const { server, gateway, alarm } = setup();
    await gateway.ensure();
    await server.flush();
    server.ack = false;
    await alarm();
    await alarm();
    expect(server.closes).toEqual([4000]);
    expect(gateway.status).toBe("waiting");
    server.ack = true;
    await alarm();
    expect(server.opened.at(-1)).toBe("wss://resume.discord.test/?v=10&encoding=json");
    expect(server.resumes()).toBe(1);
    expect((server.received.find((p) => p.op === 6)!.d as { session_id: string }).session_id).toBe("session-1");
    expect(gateway.status).toBe("ready");
  });

  it("persists the session and sequence, so a new instance resumes", async () => {
    const { server, gateway } = setup();
    await gateway.ensure();
    await server.flush();
    server.dispatch("MESSAGE_CREATE", {});
    await server.flush();
    const saved = await server.storage.get<{ sessionId: string; seq: number }>("gateway");
    expect(saved).toMatchObject({ sessionId: "session-1", seq: 2 });

    const fresh = new DiscordGateway({ token: "fake-token", connection: server, gatewayUrl: async () => "unused", onDispatch: () => {}, random: () => 0.5 });
    server.gateway = fresh;
    await fresh.ensure();
    await server.flush();
    expect((server.received.at(-1)!.d as { seq: number }).seq).toBe(2);
    expect(fresh.status).toBe("ready");
  });

  it("reconnects with backoff after a drop, and identifies anew after 4007/4009", async () => {
    const { server, gateway, alarm } = setup();
    await gateway.ensure();
    await server.flush();
    await server.drop(1006);
    expect(gateway.status).toBe("waiting");
    await alarm();
    expect(server.resumes()).toBe(1);
    await server.drop(4009);
    await alarm();
    expect(server.identifies()).toBe(2);
    expect(gateway.sessionId).toBe("session-2");
  });

  it("identifies again after a non-resumable invalid session", async () => {
    const { server, gateway, alarm } = setup();
    await gateway.ensure();
    await server.flush();
    server.frame({ op: 9, d: false });
    await server.flush();
    await alarm();
    expect(server.identifies()).toBe(2);
  });

  it("stops for good on fatal close codes", async () => {
    const { server, gateway } = setup();
    await gateway.ensure();
    await server.flush();
    await server.drop(4014);
    expect(gateway.status).toBe("failed");
    expect(gateway.failure).toContain("Message Content intent");
    await gateway.onAlarm();
    expect(server.opened).toHaveLength(1);
  });

  it("gives up on a connection that sends no hello", async () => {
    const { server, gateway, alarm } = setup();
    server.open = async (url) => void server.opened.push(url);
    await gateway.ensure();
    expect(server.alarmAt).toBe(1_000_000 + HELLO_TIMEOUT_MS);
    await alarm();
    expect(gateway.status).toBe("waiting");
  });

  it("forwards dispatches, but not READY or RESUMED", async () => {
    const { server, gateway, dispatched } = setup();
    await gateway.ensure();
    await server.flush();
    server.dispatch("MESSAGE_CREATE", {});
    server.dispatch("INTERACTION_CREATE", {});
    await server.flush();
    expect(dispatched).toEqual(["MESSAGE_CREATE", "INTERACTION_CREATE"]);
  });
});
