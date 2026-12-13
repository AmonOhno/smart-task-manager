const { test } = require("node:test");
const assert = require("node:assert/strict");
const { encode, decode, display } = require("./note-format");
const { parseMeetings, createQueue, runScheduler } = require("./scheduler");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const now = new Date("2026-01-01T00:00:00");

test("Windows integration and 49/50/51-task cleanup with protected tasks and partial failures use a mock COM service", { skip: process.platform !== "win32" }, () => {
  const meeting = { id: "mock-id", title: "Original", start: "2099-01-02T10:00:00", arguments: "safe-arguments" };
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "schedule-meetings.test.ps1")], {
    input: JSON.stringify({
      meetings: [meeting, { ...meeting, title: "Updated" }, { ...meeting, title: "Updated" }, { ...meeting, arguments: "mismatched-command" }, { ...meeting, start: "2020-01-01T10:00:00" }],
      cleanupFixtures: Array.from({ length: 51 }, (_, index) => parseMeetings("2020-01-01", `- 10:00 Past [Meet](https://example.com/${index})`, new Date("2019-01-01T00:00:00"))[0]),
      futureFixture: parseMeetings("2099-01-01", "- 10:00 Future [Meet](https://example.com/future)", now)[0],
      runningFixture: parseMeetings("2020-01-01", "- 10:00 Running [Meet](https://example.com/running)", new Date("2019-01-01T00:00:00"))[0],
    }),
    encoding: "utf8", timeout: 120000,
  });
  assert.deepEqual(JSON.parse(output.replace(/^\uFEFF/, "")).results.map((item) => item.status), ["created", "updated", "unchanged", "failed", "skipped"]);
});
const parse = (text, date = "2099-01-02") => parseMeetings(date, text, now);

test("legacy and structured notes preserve exact text", () => {
  const tasks = "## MTG\r\nexisting\n<!-- daily-notes-tasks -->\n";
  assert.deepEqual(decode(tasks), { mtg: "", tasks });
  const mtg = "- 10:00 会議 [Meet](https://example.com)\n<!-- daily-notes-tasks -->\n";
  assert.deepEqual(decode(encode(mtg, tasks)), { mtg, tasks });
  assert.equal(encode(" ", "\n"), "");
  assert.equal(display(tasks), tasks);
  assert.ok(display(encode(mtg, tasks)).startsWith("## MTG\n"));
  const collision = "<!-- daily-notes-tasks:0 -->\n<!-- daily-notes-tasks:1 -->";
  assert.deepEqual(decode(encode(collision, tasks)), { mtg: collision, tasks });
  const checkedOut = encode("meeting", "task").replaceAll("\n", "\r\n");
  assert.deepEqual(decode(checkedOut), { mtg: "meeting", tasks: "task" });
});

test("meeting identity includes date, time and normalized URL, not title", () => {
  const a = parse("- 10:00 定例 [Meet](https://example.com)")[0];
  const b = parse("- 10:00 新タイトル [Meet](https://example.com/)")[0];
  assert.equal(a.id, b.id);
  assert.equal(a.arguments, b.arguments);
  assert.notEqual(a.id, parse("- 10:00 定例 [Meet](https://example.com)", "2099-01-03")[0].id);
  assert.notEqual(a.id, parse("- 10:00 定例 [Meet](https://other.example.com)")[0].id);
  assert.equal(parse("- 10:00 定例 [Meet](https://example.com)\n\n- 10:00 定例 [Meet](https://example.com)").length, 1);
});

test("invalid input fails before scheduling", () => {
  for (const text of ["", "- 24:00 会議 [Meet](https://example.com)", "- 10:60 会議 [Meet](https://example.com)", "- 10:00 会議", "- 10:00 会議 [Meet](javascript:alert(1))", '- 10:00 会議 [Meet](https://example.com/\"&calc)', "- 10:00 会議 [Meet](https://user:password@example.com)"]) assert.throws(() => parse(text));
  assert.throws(() => parse("- 10:00 会議 [Meet](https://example.com)", "2099-02-30"));
  assert.deepEqual(parse("- 10:00 会議 [Meet](https://example.com)", "2020-01-01"), []);
  assert.throws(() => parse("- 10:00 会議 [Meet](https://example.com)\n- 10:00 別名 [Meet](https://example.com)"), /2行目/);
});

test("past and current meetings are ignored while future meetings remain", async () => {
  const content = "- 09:00 過去 [Meet](https://example.com/past)\n- 10:00 現在 [Meet](https://example.com/current)\n- 11:00 未来 [Meet](https://example.com/future)";
  const meetings = parseMeetings("2026-11-18", content, new Date("2026-11-18T10:00:00"));
  assert.equal(meetings.length, 1);
  assert.equal(meetings[0].title, "未来");
  assert.deepEqual(parseMeetings("2026-11-18", content, new Date("2026-11-18T12:00:00")), []);
});

test("URL metacharacters remain data in encoded start command", () => {
  const meeting = parse("- 10:00 会議 [Meet](https://example.com/?a=1&b=%22%26%25&c=hello%20world)")[0];
  const script = Buffer.from(meeting.arguments.split(" ").at(-1), "base64").toString("utf16le");
  assert.ok(script.startsWith("Start-Process -FilePath"));
  const encodedUrl = script.match(/FromBase64String\('([^']+)'\)/)[1];
  assert.equal(Buffer.from(encodedUrl, "base64").toString(), meeting.url);
});

test("queue serializes calls and recovers from failure", async () => {
  let active = 0;
  const queue = createQueue(async (value) => {
    assert.equal(active++, 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (value === "fail") throw new Error("failure");
    return value;
  });
  const results = await Promise.allSettled([queue("fail"), queue("ok")]);
  assert.equal(results[0].status, "rejected");
  assert.equal(results[1].value, "ok");
});

test("PowerShell transport uses stdin and handles errors", async () => {
  let payload;
  const execute = (file, args, options, callback) => {
    assert.equal(file, "powershell.exe");
    assert.ok(args.includes("-File"));
    queueMicrotask(() => callback(null, '{"results":[]}'));
    return { stdin: { on() {}, end(value) { payload = JSON.parse(value); } } };
  };
  assert.deepEqual(await runScheduler([{ title: "会議" }], execute), { results: [] });
  assert.equal(payload.meetings[0].title, "会議");
  assert.equal(payload.cleanupOnly, false);
  await runScheduler([], execute);
  assert.deepEqual(payload, { meetings: [], cleanupOnly: true });
  await assert.rejects(runScheduler([{ title: "会議" }], (...args) => {
    queueMicrotask(() => args.at(-1)(new Error("denied"), ""));
    return { stdin: { on() {}, end() {} } };
  }));
});
