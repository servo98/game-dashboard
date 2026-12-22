import { describe, expect, it } from "vitest";
import { connectAddress } from "./ip";

describe("connectAddress", () => {
  it("returns mc.domain for port 25565, without scheme", () => {
    expect(connectAddress(25565, "aypapol.com")).toBe("mc.aypapol.com");
    expect(connectAddress(25565, "custom.net")).toBe("mc.custom.net");
  });

  it("returns the https subdomain for the ports nginx serves", () => {
    expect(connectAddress(30000, "aypapol.com")).toBe("https://rolcito.aypapol.com");
    expect(connectAddress(8080, "aypapol.com")).toBe("https://desglosador3000.aypapol.com");
  });

  it("returns domain:port when the port does not answer as web", () => {
    expect(connectAddress(2456, "aypapol.com")).toBe("aypapol.com:2456");
    expect(connectAddress(19132, "example.com", null)).toBe("example.com:19132");
  });

  it("uses the scheme the port actually speaks", () => {
    expect(connectAddress(8620, "aypapol.com", "http")).toBe("http://aypapol.com:8620");
    expect(connectAddress(3400, "aypapol.com", "https")).toBe("https://aypapol.com:3400");
  });
});
