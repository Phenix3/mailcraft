import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const mocks = vi.hoisted(() => ({
  countUsers: vi.fn(),
  createUser: vi.fn(),
  getUserByEmail: vi.fn(),
}));

vi.mock("./db", async importOriginal => ({
  ...(await importOriginal<typeof import("./db")>()),
  countUsers: mocks.countUsers,
  createUser: mocks.createUser,
  getUserByEmail: mocks.getUserByEmail,
  ensureDbOrThrow: vi.fn(),
  getUserByOpenId: vi.fn(async (openId: string) => ({
    id: 1,
    openId,
    ...mocks.createUser.mock.calls[0]?.[0],
  })),
}));
vi.mock("./_core/env", async importOriginal => {
  const { ENV } = await importOriginal<typeof import("./_core/env")>();
  return { ENV: { ...ENV, cookieSecret: "secret-de-test" } };
});

import { appRouter } from "./routers";

const caller = () =>
  appRouter.createCaller({
    user: null,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: { cookie: vi.fn() } as unknown as TrpcContext["res"],
  });
const account = { email: "ada@example.test", password: "motdepasse-test" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ALLOW_SIGNUPS", "");
  vi.stubEnv("ADMIN_EMAIL", "");
  mocks.getUserByEmail.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("ouverture des inscriptions", () => {
  it("accepte le premier compte et le rend administrateur", async () => {
    mocks.countUsers.mockResolvedValue(0);
    expect(await caller().auth.signupMode()).toBe("first");
    await expect(caller().auth.register(account)).resolves.toMatchObject({
      email: account.email,
      role: "admin",
    });
  });

  it("refuse les comptes suivants sans révéler les adresses connues", async () => {
    mocks.countUsers.mockResolvedValue(1);
    expect(await caller().auth.signupMode()).toBe("closed");
    await expect(caller().auth.register(account)).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "Les inscriptions sont fermées.",
    });
    expect(mocks.getUserByEmail).not.toHaveBeenCalled();
    expect(mocks.createUser).not.toHaveBeenCalled();
  });

  it("rouvre les inscriptions avec ALLOW_SIGNUPS=true", async () => {
    vi.stubEnv("ALLOW_SIGNUPS", "true");
    mocks.countUsers.mockResolvedValue(1);
    expect(await caller().auth.signupMode()).toBe("open");
    await expect(caller().auth.register(account)).resolves.toMatchObject({
      role: "user",
    });
  });

  it("réserve le premier compte à ADMIN_EMAIL", async () => {
    vi.stubEnv("ADMIN_EMAIL", "Admin@example.test");
    mocks.countUsers.mockResolvedValue(0);
    await expect(caller().auth.register(account)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(mocks.createUser).not.toHaveBeenCalled();
    await expect(
      caller().auth.register({ ...account, email: "admin@example.test" })
    ).resolves.toMatchObject({ role: "admin" });
  });
});
