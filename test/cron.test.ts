import { describe, expect, it } from "vitest";
import { CronError, isTimeZone, nextRun, nextRuns, parseCron, shortestGapMinutes } from "../src/index.js";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString();

describe("cron", () => {
  it("parses lists, ranges, steps and names", () => {
    const cron = parseCron("*/15 9-17/4 1,15 JAN-mar mon-FRI");
    expect([...cron.minutes]).toEqual([0, 15, 30, 45]);
    expect([...cron.hours]).toEqual([9, 13, 17]);
    expect([...cron.days]).toEqual([1, 15]);
    expect([...cron.months]).toEqual([1, 2, 3]);
    expect([...cron.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect(cron.eitherDay).toBe(true);
    expect([...parseCron("0 0 * * 7").weekdays]).toEqual([0]);
    expect(parseCron(" 0  9 * *  1 ").source).toBe("0 9 * * 1");
  });

  it("names the field that is wrong", () => {
    expect(() => parseCron("0 9 * *")).toThrow(/five fields/);
    expect(() => parseCron("60 9 * * 1")).toThrow(CronError);
    expect(() => parseCron("0 25 * * 1")).toThrow(/hour: 25 is outside 0-23/);
    expect(() => parseCron("0 9 * * 1-")).toThrow(/day of week/);
    expect(() => parseCron("0 9 5-1 * *")).toThrow(/runs backwards/);
    expect(() => parseCron("*/0 9 * * *")).toThrow(/step/);
  });

  it("finds the next run in UTC and in a zone", () => {
    const monday9 = parseCron("0 9 * * 1");
    // 2026-01-01 is a Thursday.
    expect(iso(nextRun(monday9, "UTC", at("2026-01-01T00:00:00Z")))).toBe("2026-01-05T09:00:00.000Z");
    expect(iso(nextRun(monday9, "Asia/Ho_Chi_Minh", at("2026-01-01T00:00:00Z")))).toBe("2026-01-05T02:00:00.000Z");
    // Strictly after: a run at the very minute moves to the next week.
    expect(iso(nextRun(monday9, "UTC", at("2026-01-05T09:00:00Z")))).toBe("2026-01-12T09:00:00.000Z");
    expect(iso(nextRun(parseCron("* * * * *"), "UTC", at("2026-01-01T00:00:30Z")))).toBe("2026-01-01T00:01:00.000Z");
  });

  it("keeps wall-clock time across DST and skips a time the clocks jump over", () => {
    const daily = parseCron("30 9 * * *");
    expect(nextRuns(daily, "America/New_York", at("2026-03-07T00:00:00Z"), 2).map(iso)).toEqual([
      "2026-03-07T14:30:00.000Z",
      "2026-03-08T13:30:00.000Z",
    ]);
    // 02:30 does not exist on 2026-03-08 in New York.
    expect(iso(nextRun(parseCron("30 2 * * *"), "America/New_York", at("2026-03-08T00:00:00Z")))).toBe("2026-03-09T06:30:00.000Z");
  });

  it("matches either day field when both are set, and finds rare dates", () => {
    const cron = parseCron("0 0 13 * 5");
    expect(nextRuns(cron, "UTC", at("2026-02-01T00:00:00Z"), 3).map(iso)).toEqual([
      "2026-02-06T00:00:00.000Z",
      "2026-02-13T00:00:00.000Z",
      "2026-02-20T00:00:00.000Z",
    ]);
    expect(iso(nextRun(parseCron("0 0 29 2 *"), "UTC", at("2026-01-01T00:00:00Z")))).toBe("2028-02-29T00:00:00.000Z");
    expect(() => nextRun(parseCron("0 0 31 2 *"), "UTC", 0)).toThrow(/never fires/);
  });

  it("measures the shortest gap and knows zones", () => {
    expect(shortestGapMinutes(parseCron("0 9 * * 1"), "UTC", 0)).toBe(7 * 24 * 60);
    expect(shortestGapMinutes(parseCron("0,30 9 * * *"), "UTC", 0)).toBe(30);
    expect(isTimeZone("Asia/Ho_Chi_Minh")).toBe(true);
    expect(isTimeZone("Mars/Olympus")).toBe(false);
  });
});
