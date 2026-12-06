import { expect, test } from "bun:test";
import { ApiError, type User } from "../api";
import { resolveAuthCheck } from "./AuthContext";

const sampleUser: User = {
  id: "user_1",
  username: "aka",
  displayName: "Aka",
  role: "admin",
  hasShops: true,
};

test("resolveAuthCheck retries transient 5xx/network errors and recovers without logging out", async () => {
  let calls = 0;
  const delays: number[] = [];
  const outcome = await resolveAuthCheck(
    async () => {
      calls += 1;
      if (calls === 1) throw new ApiError("D1 overloaded", 500, "INTERNAL_ERROR");
      if (calls === 2) throw new TypeError("Failed to fetch");
      return { user: sampleUser };
    },
    {
      retryDelaysMs: [10, 20],
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );

  expect(calls).toBe(3);
  expect(delays).toEqual([10, 20]);
  expect(outcome).toEqual({ status: "authenticated", user: sampleUser });
});

test("resolveAuthCheck returns error (not unauthenticated) when transient 500 persists", async () => {
  let calls = 0;
  const outcome = await resolveAuthCheck(
    async () => {
      calls += 1;
      throw new ApiError("An unexpected error occurred.", 500, "INTERNAL_ERROR");
    },
    { retryDelaysMs: [1, 2], sleep: async () => {} },
  );

  expect(calls).toBe(3);
  expect(outcome.status).toBe("error");
});

test("resolveAuthCheck marks 401 or null user as unauthenticated without retrying", async () => {
  let calls = 0;
  const nullOutcome = await resolveAuthCheck(
    async () => {
      calls += 1;
      return { user: null };
    },
    { retryDelaysMs: [1, 2], sleep: async () => {} },
  );
  expect(calls).toBe(1);
  expect(nullOutcome).toEqual({ status: "unauthenticated" });

  calls = 0;
  const unauthorizedOutcome = await resolveAuthCheck(
    async () => {
      calls += 1;
      throw new ApiError("请先登录", 401, "AUTHENTICATION_REQUIRED");
    },
    { retryDelaysMs: [1, 2], sleep: async () => {} },
  );
  expect(calls).toBe(1);
  expect(unauthorizedOutcome).toEqual({ status: "unauthenticated" });
});
