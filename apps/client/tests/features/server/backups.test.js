/** @jest-environment jsdom */
import { jest } from "@jest/globals";
import { createBackupScreen } from "../../../static/js/features/server/backups.js";

describe("owner backup inventory", () => {
  let content;
  let api;
  let render;
  beforeEach(() => {
    content = document.createElement("main");
    api = jest.fn();
    render = createBackupScreen({ content, api, t: (key) => key, formatDate: (value) => value, toast: jest.fn() });
  });

  test("renders sanitized set data without injecting markup", async () => {
    api.mockResolvedValueOnce({ backups: [{ id: "20261204T131219.592974Z", world: "<img src=x onerror=alert(1)>", created_at: "2026-12-04T13:12:24Z" }] });
    await render();
    expect(content.querySelectorAll("img")).toHaveLength(0);
    expect(content.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(content.textContent).toContain("20261204T131219.592974Z");
  });

  test("distinguishes an empty inventory", async () => {
    api.mockResolvedValueOnce({ backups: [] });
    await render();
    expect(content.textContent).toContain("backupEmpty");
  });

  test("verifies exactly the selected set through the API", async () => {
    api.mockResolvedValueOnce({ backups: [{ id: "20261204T131219.592974Z", world: "World" }] });
    api.mockResolvedValueOnce({ ok: true, id: "20261204T131219.592974Z" });
    await render();
    content.querySelector("button[data-backup-id]").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(api).toHaveBeenLastCalledWith("/api/backups/20261204T131219.592974Z/verify");
    expect(content.textContent).toContain("backupVerified");
  });

  test("surfaces an unauthorized response without a success claim", async () => {
    api.mockRejectedValueOnce(new Error("403"));
    await render();
    expect(content.textContent).toContain("backupUnavailable");
    expect(content.textContent).not.toContain("backupVerified");
  });
});
