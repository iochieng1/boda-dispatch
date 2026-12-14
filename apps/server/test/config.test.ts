import { describe, expect, it } from "vitest";

import { loadConfig } from "../src/config.js";

const validEnv = {
  DATABASE_URL: "postgres://u:p@localhost:5432/db",
  REDIS_URL: "redis://localhost:6379",
  JWT_SECRET: "test-jwt-secret-that-is-at-least-32-chars",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    expect(loadConfig(validEnv)).toEqual({
      ...validEnv,
      NODE_ENV: "development",
      PORT: 4000,
      HOST: "0.0.0.0",
      LOG_LEVEL: "info",
      LOGIN_MAX_ATTEMPTS_PER_IP: 20,
      LOGIN_MAX_ATTEMPTS_PER_EMAIL: 10,
      LOGIN_RATE_WINDOW_SECONDS: 900,
      TRUST_PROXY: false,
      REFRESH_REUSE_GRACE_SECONDS: 30,
      CORS_ORIGINS: ["http://localhost:3000"],
      SMS_PROVIDER: "console",
      RIDER_CODE_TTL_SECONDS: 300,
      RIDER_CODE_MAX_ATTEMPTS: 5,
      RIDER_CODE_MAX_PER_PHONE: 5,
      RIDER_MAX_REQUESTS_PER_IP: 300,
      PUSH_PROVIDER: "console",
      PUSH_ACK_FALLBACK_SECONDS: 60,
      SMS_FALLBACK_RETRY_SECONDS: 30,
      SMS_FALLBACK_POLL_INTERVAL_MS: 5000,
    });
  });

  it("needs Africa's Talking credentials to use it", () => {
    expect(() =>
      loadConfig({ ...validEnv, SMS_PROVIDER: "africastalking" }),
    ).toThrow(/AFRICASTALKING_USERNAME.*\n.*AFRICASTALKING_API_KEY/);
    expect(
      loadConfig({
        ...validEnv,
        SMS_PROVIDER: "africastalking",
        AFRICASTALKING_USERNAME: "sandbox",
        AFRICASTALKING_API_KEY: "key",
      }).SMS_PROVIDER,
    ).toBe("africastalking");
  });

  it("coerces PORT to a number", () => {
    expect(loadConfig({ ...validEnv, PORT: "8080" }).PORT).toBe(8080);
  });

  it("splits and trims CORS_ORIGINS", () => {
    expect(
      loadConfig({
        ...validEnv,
        CORS_ORIGINS: "https://boda.example, http://localhost:3000",
      }).CORS_ORIGINS,
    ).toEqual(["https://boda.example", "http://localhost:3000"]);
  });

  it("rejects an invalid CORS origin", () => {
    expect(() =>
      loadConfig({ ...validEnv, CORS_ORIGINS: "not a url" }),
    ).toThrow(/CORS_ORIGINS/);
  });

  it("rejects an unknown NODE_ENV", () => {
    expect(() => loadConfig({ ...validEnv, NODE_ENV: "staging" })).toThrow(
      /NODE_ENV/,
    );
  });

  it("rejects a JWT_SECRET shorter than 32 characters", () => {
    expect(() => loadConfig({ ...validEnv, JWT_SECRET: "short" })).toThrow(
      /JWT_SECRET/,
    );
  });

  it("fails fast and lists every missing variable", () => {
    expect(() => loadConfig({})).toThrow(
      /DATABASE_URL[\s\S]*REDIS_URL[\s\S]*JWT_SECRET/,
    );
  });
});
