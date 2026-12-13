const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const NoteFormat = require("./note-format");

function setup({ failSave = false, cleanup } = {}) {
  const elements = new Map();
  const requests = [];
  function element(id) {
    if (elements.has(id)) return elements.get(id);
    const listeners = {};
    const node = {
      value: "", textContent: "", innerHTML: "", style: {}, disabled: false,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(event, handler) { listeners[event] = handler; },
      emit(event) { return listeners[event]?.({ target: node }); },
      querySelector() { return node; }, focus() {},
    };
    elements.set(id, node);
    return node;
  }
  const document = {
    getElementById: element,
    querySelectorAll: () => [],
    querySelector: () => element("preview"),
    addEventListener() {},
    createElement: () => ({ textContent: "", get innerHTML() { return this.textContent.replaceAll("<", "&lt;"); } }),
  };
  const context = {
    document, NoteFormat, Date, setTimeout, clearTimeout, console,
    localStorage: { getItem() { return null; }, setItem() {} },
    ResizeObserver: class { observe() {} },
    fetch: async (url, options) => {
      requests.push({ url, options });
      let data = {};
      if (url === "/api/notes") data = { notes: {} };
      if (url === "/api/projects") data = { projects: [] };
      if (url === "/api/schedule-meetings") data = { results: [{ status: "updated" }], cleanup };
      return { ok: !(failSave && url.startsWith("/api/notes/")), json: async () => data };
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "app.js"), "utf8"), context);
  return { element, requests };
}
const ready = () => new Promise((resolve) => setImmediate(resolve));

test("editing then immediately switching date preserves original date and both sections", async () => {
  const { element, requests } = setup();
  await ready();
  const originalDate = element("current-date").value;
  element("mtg-editor").value = "- 10:00 会議 [Meet](https://example.com)";
  element("mtg-editor").emit("input");
  element("note-editor").value = "日次タスク";
  element("note-editor").emit("input");
  element("next-date").emit("click");
  assert.equal(element("mtg-editor").value, "");
  await ready();
  const saves = requests.filter((request) => request.options?.method === "POST");
  assert.equal(saves.length, 1);
  assert.equal(saves[0].url, `/api/notes/${originalDate}`);
  const note = NoteFormat.decode(JSON.parse(saves[0].options.body).content);
  assert.equal(note.tasks, "日次タスク");
  assert.ok(note.mtg.includes("会議"));
  element("prev-date").emit("click");
  assert.equal(element("note-editor").value, "日次タスク");
  assert.equal(element("mtg-editor").value, note.mtg);
});

test("failed HTTP save is not shown as saved", async () => {
  const { element } = setup({ failSave: true });
  await ready();
  element("note-editor").value = "task";
  element("note-editor").emit("input");
  await new Promise((resolve) => setTimeout(resolve, 550));
  assert.match(element("save-status").textContent, /保存失敗/);
});

test("schedule button reports cleanup count and partial deletion errors", async () => {
  const { element } = setup({ cleanup: { deleted: 50, errors: ["Mock deletion denied"] } });
  await ready();
  await element("schedule-meetings").emit("click");
  assert.match(element("schedule-status").textContent, /過去タスク削除 50件/);
  assert.match(element("schedule-status").textContent, /削除失敗: Mock deletion denied/);
});

test("schedule button captures date and MTG content and reports update", async () => {
  const { element, requests } = setup();
  await ready();
  element("mtg-editor").value = "- 10:00 会議 [Meet](https://example.com)";
  await element("schedule-meetings").emit("click");
  const request = requests.find((item) => item.url === "/api/schedule-meetings");
  assert.deepEqual(JSON.parse(request.options.body), { date: element("current-date").value, content: element("mtg-editor").value });
  assert.match(element("schedule-status").textContent, /タイトル更新 1件/);
  assert.equal(element("schedule-meetings").disabled, false);
});
