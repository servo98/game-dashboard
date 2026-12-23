import { describe, expect, it } from "vitest";
import { connectAddress, formatDuration, formatLine, formatSize, isWebAddress } from "./format";

describe("connectAddress", () => {
  it("returns mc.domain for port 25565, without scheme", () => {
    expect(connectAddress(25565, "aypapol.com")).toBe("mc.aypapol.com");
  });

  it("returns the https subdomain for the ports nginx serves", () => {
    expect(connectAddress(30000, "aypapol.com")).toBe("https://rolcito.aypapol.com");
    expect(connectAddress(8080, "aypapol.com")).toBe("https://desglosador3000.aypapol.com");
    expect(connectAddress(8790, "aypapol.com")).toBe("https://outwave.aypapol.com");
  });

  it("returns domain:port when the port does not answer as web", () => {
    expect(connectAddress(27015, "aypapol.com")).toBe("aypapol.com:27015");
    expect(connectAddress(2456, "aypapol.com", null)).toBe("aypapol.com:2456");
  });

  it("uses the scheme the port actually speaks", () => {
    expect(connectAddress(8620, "aypapol.com", "http")).toBe("http://aypapol.com:8620");
    expect(connectAddress(3400, "aypapol.com", "https")).toBe("https://aypapol.com:3400");
  });

  it("keeps the subdomain whatever the port answered", () => {
    expect(connectAddress(25565, "aypapol.com", "http")).toBe("mc.aypapol.com");
    expect(connectAddress(30000, "aypapol.com", null)).toBe("https://rolcito.aypapol.com");
  });
});

describe("isWebAddress", () => {
  it("is true for http and https addresses", () => {
    expect(isWebAddress("http://aypapol.com:8620")).toBe(true);
    expect(isWebAddress("https://rolcito.aypapol.com")).toBe(true);
  });

  it("is false for game addresses", () => {
    expect(isWebAddress("mc.aypapol.com")).toBe(false);
    expect(isWebAddress("aypapol.com:2456")).toBe(false);
  });
});

describe("formatDuration", () => {
  it("formats seconds only", () => {
    expect(formatDuration(45)).toBe("45s");
  });

  it("formats minutes and seconds", () => {
    expect(formatDuration(125)).toBe("2m 5s");
  });

  it("formats hours and minutes", () => {
    expect(formatDuration(3661)).toBe("1h 1m");
  });

  it("handles exact minute boundary", () => {
    expect(formatDuration(60)).toBe("1m 0s");
  });

  it("handles exact hour boundary", () => {
    expect(formatDuration(3600)).toBe("1h 0m");
  });

  it("handles zero", () => {
    expect(formatDuration(0)).toBe("0s");
  });
});

describe("formatSize", () => {
  it("formats bytes to KB", () => {
    expect(formatSize(512 * 1024)).toBe("512 KB");
  });

  it("formats bytes to MB", () => {
    expect(formatSize(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("formats bytes to GB", () => {
    expect(formatSize(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
  });

  it("formats small values", () => {
    expect(formatSize(1024)).toBe("1 KB");
  });
});

describe("formatLine", () => {
  it("converts ISO timestamp tab-separated to local time format", () => {
    const result = formatLine("2026-02-28T14:30:45Z\tServer started");
    // Locale may include AM/PM markers, so just check the general structure
    expect(result).toMatch(/^\[.+\] Server started$/);
    expect(result).not.toContain("\t");
  });

  it("returns non-timestamped lines unchanged", () => {
    expect(formatLine("Just a regular log line")).toBe("Just a regular log line");
  });

  it("returns lines without tab unchanged", () => {
    expect(formatLine("2026-02-28T14:30:45Z no tab")).toBe("2026-02-28T14:30:45Z no tab");
  });

  it("returns lines with invalid date unchanged", () => {
    expect(formatLine("not-a-date\tsome message")).toBe("not-a-date\tsome message");
  });
});
