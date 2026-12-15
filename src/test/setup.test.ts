import { expect, it } from "vitest";

// node 25+ has a localStorage global of its own that hides jsdom's unless
// vitest.config.ts switches it off; without this every other test fails
it("gives tests jsdom's localStorage, not node's", () => {
  expect(window.localStorage).toBeInstanceOf(window.Storage);
  window.localStorage.setItem("key", "value");
  expect(window.localStorage.getItem("key")).toBe("value");
});
