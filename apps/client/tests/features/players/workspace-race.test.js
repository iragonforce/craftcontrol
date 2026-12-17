/** @jest-environment jsdom */
import { jest } from "@jest/globals";
import { createPlayersWorkspace } from "../../../static/js/features/players/workspace.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture() {
  const html = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../templates/index.html"), "utf8");
  const parsed = new DOMParser().parseFromString(html, "text/html");
  document.body.replaceChildren();
  for (const id of ["tpl-players-screen", "tpl-player-overview-stat", "tpl-player-roster-row"]) {
    document.body.append(document.importNode(parsed.getElementById(id), true));
  }
  const content = document.createElement("main");
  document.body.append(content);
  const api = jest.fn();
  const toast = jest.fn();
  const state = { user: { role: "owner" } };
  const render = createPlayersWorkspace({
    state, content, api, toast, t: (key) => key,
    localized: (_, english) => english, $: (selector) => document.querySelector(selector),
    getSettingsFeature: () => ({ playerSettingsMarkup: () => "", bindSegmentedControls() {}, bindSettingFields() {} }),
    formatDuration: String, formatDate: String, renderPlayerDetail: jest.fn()
  });
  return { content, api, toast, render };
}

test("a superseded owner-access response cannot overwrite the newer roster", async () => {
  const { content, api, toast, render } = fixture();
  const oldAccess = deferred();
  const player = { name: "iragonforce", online: true, total_play_seconds: 42 };
  api.mockResolvedValueOnce({ players: [player] })
     .mockReturnValueOnce(oldAccess.promise)
     .mockResolvedValueOnce({ players: [player] })
     .mockResolvedValueOnce({ players: [] });
  const first = render();
  await Promise.resolve();
  await render();
  const roster = content.querySelector(".player-management-list");
  expect(roster).not.toBeNull();
  expect(roster.textContent).toContain("iragonforce");
  oldAccess.resolve({ players: [] });
  await first;
  expect(content.querySelector(".player-management-list")).toBe(roster);
  expect(toast).not.toHaveBeenCalled();
});

test("navigation away ignores an obsolete roster request", async () => {
  const { content, api, toast, render } = fixture();
  const old = deferred();
  api.mockReturnValueOnce(old.promise);
  const pending = render();
  content.innerHTML = "<section>Other screen</section>";
  old.resolve({ players: [] });
  await pending;
  expect(content.textContent).toBe("Other screen");
  expect(api).toHaveBeenCalledTimes(1);
  expect(toast).not.toHaveBeenCalled();
});

test("obsolete request errors are not displayed on a new screen", async () => {
  const { content, api, toast, render } = fixture();
  const old = deferred();
  api.mockReturnValueOnce(old.promise);
  const pending = render();
  content.innerHTML = "<section>Other screen</section>";
  old.reject(new Error("obsolete failure"));
  await pending;
  expect(content.textContent).toBe("Other screen");
  expect(toast).not.toHaveBeenCalled();
});
