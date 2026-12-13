const http = require("http");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");

const { parseMeetings, createQueue } = require("./scheduler");
const scheduleMeetings = createQueue();

const PORT = 49849;
const APP_DIR = __dirname;

const DATA_DIR = path.resolve("C:/Users/ohno_a/Desktop/MyProject/my-task-data/data");
const TASK_FILE = path.join(DATA_DIR, "task.md");
const MEMO_FILE = path.join(DATA_DIR, "memo.md");
const NOTES_DIR = path.join(DATA_DIR, "notes");
const TASKS_DIR = path.resolve(APP_DIR, "_tasks");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function serveStatic(res, filePath) {
  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || "application/octet-stream";

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}

function readBody(req, limit = Infinity) {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        body = "";
        reject(new Error("リクエスト本文が長すぎます。"));
      } else {
        body += chunk;
      }
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = url.pathname;

  // CORS headers for local dev
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (pathname === "/api/schedule-meetings") {
    res.removeHeader("Access-Control-Allow-Origin");
    const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    if (!hosts.includes(req.headers.host) || (req.headers.origin && !hosts.some((host) => req.headers.origin === `http://${host}`)) || req.headers["sec-fetch-site"] === "cross-site") {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "ローカルアプリからのみ実行できます。" }));
      return;
    }
    if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) {
      res.writeHead(405);
      res.end();
      return;
    }
    try {
      const body = await readBody(req, 100000);
      const { date, content } = JSON.parse(body);
      const meetings = parseMeetings(date, content);
      const result = await scheduleMeetings(meetings);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // API: Get data/task.md content
  if (pathname === "/api/tasks" && req.method === "GET") {
    fs.readFile(TASK_FILE, "utf-8", (err, data) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ content: err ? "" : data }));
    });
    return;
  }

  // API: Save data/task.md content
  if (pathname === "/api/tasks" && req.method === "POST") {
    const body = await readBody(req);
    try {
      const { content } = JSON.parse(body);
      fs.writeFileSync(TASK_FILE, content, "utf-8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: Get data/memo.md content
  if (pathname === "/api/memo" && req.method === "GET") {
    fs.readFile(MEMO_FILE, "utf-8", (err, data) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ content: err ? "" : data }));
    });
    return;
  }

  // API: Save data/memo.md content
  if (pathname === "/api/memo" && req.method === "POST") {
    const body = await readBody(req);
    try {
      const { content } = JSON.parse(body);
      fs.writeFileSync(MEMO_FILE, content, "utf-8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: List all daily notes (dates)
  if (pathname === "/api/notes" && req.method === "GET") {
    if (!fs.existsSync(NOTES_DIR)) fs.mkdirSync(NOTES_DIR, { recursive: true });
    fs.readdir(NOTES_DIR, (err, files) => {
      if (err) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ notes: {} }));
        return;
      }
      const notes = {};
      files
        .filter((f) => f.endsWith(".md"))
        .forEach((f) => {
          const date = f.replace(".md", "");
          notes[date] = fs.readFileSync(path.join(NOTES_DIR, f), "utf-8");
        });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ notes }));
    });
    return;
  }

  // API: Get a single daily note
  if (pathname.startsWith("/api/notes/") && req.method === "GET") {
    const date = decodeURIComponent(pathname.replace("/api/notes/", ""));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid date format" }));
      return;
    }
    const filePath = path.join(NOTES_DIR, `${date}.md`);
    fs.readFile(filePath, "utf-8", (err, data) => {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ content: err ? "" : data }));
    });
    return;
  }

  // API: Save a daily note
  if (pathname.startsWith("/api/notes/") && req.method === "POST") {
    const date = decodeURIComponent(pathname.replace("/api/notes/", ""));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: "Invalid date format" }));
      return;
    }
    if (!fs.existsSync(NOTES_DIR)) fs.mkdirSync(NOTES_DIR, { recursive: true });
    const body = await readBody(req);
    try {
      const { content } = JSON.parse(body);
      const filePath = path.join(NOTES_DIR, `${date}.md`);
      if (content.trim() === "") {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } else {
        fs.writeFileSync(filePath, content, "utf-8");
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: List projects in _tasks folder
  if (pathname === "/api/projects" && req.method === "GET") {
    fs.readdir(TASKS_DIR, { withFileTypes: true }, (err, entries) => {
      if (err) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ projects: [], basePath: "" }));
        return;
      }
      const projects = entries
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      const basePath = TASKS_DIR.replace(/\\/g, "/");
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ projects, basePath }));
    });
    return;
  }

  // API: Open folder in Explorer
  if (pathname === "/api/open-folder" && req.method === "POST") {
    const body = await readBody(req);
    try {
      const { folder } = JSON.parse(body);
      const folderPath = path.join(TASKS_DIR, folder);

      if (!folderPath.startsWith(TASKS_DIR)) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }

      if (!fs.existsSync(folderPath)) {
        res.writeHead(404);
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      }

      exec(`explorer "${folderPath}"`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // API: Get project files
  if (pathname.startsWith("/api/projects/") && req.method === "GET") {
    const projectName = decodeURIComponent(pathname.replace("/api/projects/", ""));
    const projectDir = path.join(TASKS_DIR, projectName);

    if (!projectDir.startsWith(TASKS_DIR)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    fs.readdir(projectDir, { withFileTypes: true }, (err, entries) => {
      if (err) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const files = entries.filter((e) => e.isFile()).map((e) => e.name);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ files }));
    });
    return;
  }

  // Static file serving
  let filePath = pathname === "/" ? "/index.html" : pathname;
  filePath = path.join(APP_DIR, filePath);

  if (!filePath.startsWith(APP_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  serveStatic(res, filePath);
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Daily Notes server running at http://localhost:${PORT}`);
  scheduleMeetings([]).then(({ cleanup }) => {
    console.log(`過去MTGタスクの削除: ${cleanup.deleted}件`);
    if (cleanup.errors.length) console.error("過去MTGタスクの削除失敗:", cleanup.errors.join("\n"));
  }).catch((error) => console.error("過去MTGタスクの削除確認失敗:", error.message));
});