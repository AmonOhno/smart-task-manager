(() => {
  "use strict";

  const API_BASE = "";
  const errorBanner = document.getElementById("error-banner");
  let errorHideTimer = null;

  function showError(msg) {
    errorBanner.textContent = `⚠ ${msg}`;
    errorBanner.classList.add("show");
    if (errorHideTimer) clearTimeout(errorHideTimer);
    errorHideTimer = setTimeout(() => {
      errorBanner.classList.remove("show");
    }, 8000);
  }

  function clearError() {
    errorBanner.classList.remove("show");
  }

  // DOM elements
  const dateInput = document.getElementById("current-date");
  const prevBtn = document.getElementById("prev-date");
  const nextBtn = document.getElementById("next-date");
  const todayBtn = document.getElementById("today-btn");
  const mtgEditor = document.getElementById("mtg-editor");
  const mtgPreview = document.getElementById("mtg-preview");
  const scheduleButton = document.getElementById("schedule-meetings");
  const scheduleStatus = document.getElementById("schedule-status");
  const noteEditor = document.getElementById("note-editor");
  const notePreview = document.getElementById("note-preview");
  const saveStatus = document.getElementById("save-status");
  const editorDateLabel = document.getElementById("editor-date-label");
  const timeline = document.getElementById("timeline");

  const taskEditor = document.getElementById("task-editor");
  const taskPreview = document.getElementById("task-preview");
  const taskSaveStatus = document.getElementById("task-save-status");

  const memoEditor = document.getElementById("memo-editor");
  const memoPreview = document.getElementById("memo-preview");
  const memoSaveStatus = document.getElementById("memo-save-status");

  const slashMenu = document.getElementById("slash-menu");
  const linkOverlay = document.getElementById("link-dialog-overlay");
  const linkTextInput = document.getElementById("link-text");
  const linkUrlInput = document.getElementById("link-url");
  const linkInsertBtn = document.getElementById("link-insert");
  const linkCancelBtn = document.getElementById("link-cancel");

  // State
  let currentDate = formatDate(new Date());
  let saveTimer = null;
  let taskSaveTimer = null;
  let memoSaveTimer = null;
  const openDates = new Set();
  let projects = [];
  let slashMenuOpen = false;
  let slashSelectedIndex = 0;
  let slashFilteredProjects = [];
  let slashStartPos = -1;
  let linkTargetEditor = null;
  let linkBracketPos = -1;
  let tasksBasePath = "";

  // --- 幅調整（リサイズ）機能の実装 ---
  function initResizablePanes() {
    const panelLeft = document.getElementById("panel-left");
    const panelCenter = document.getElementById("panel-center");
    const panelRight = document.getElementById("panel-right");
    const resizer1 = document.getElementById("resizer-1");
    const resizer2 = document.getElementById("resizer-2");

    if (!resizer1 || !resizer2) return;

    // LocalStorageから前回の幅を復元
    const savedLeft = localStorage.getItem("dn_panel_left_width");
    const savedCenter = localStorage.getItem("dn_panel_center_width");
    const savedRight = localStorage.getItem("dn_panel_right_width");

    if (savedLeft) panelLeft.style.width = savedLeft;
    if (savedCenter) panelCenter.style.width = savedCenter;
    if (savedRight) panelRight.style.width = savedRight;

    setupResizer(resizer1, (e, startX, startLeftWidth, startCenterWidth) => {
      const dx = e.clientX - startX;
      const newLeft = Math.max(180, startLeftWidth + dx);
      const newCenter = Math.max(200, startCenterWidth - dx);
      panelLeft.style.width = `${newLeft}px`;
      panelCenter.style.width = `${newCenter}px`;
      localStorage.setItem("dn_panel_left_width", `${newLeft}px`);
      localStorage.setItem("dn_panel_center_width", `${newCenter}px`);
    }, panelLeft, panelCenter);

    setupResizer(resizer2, (e, startX, startCenterWidth, startRightWidth) => {
      const dx = e.clientX - startX;
      const newCenter = Math.max(200, startCenterWidth + dx);
      const newRight = Math.max(180, startRightWidth - dx);
      panelCenter.style.width = `${newCenter}px`;
      panelRight.style.width = `${newRight}px`;
      localStorage.setItem("dn_panel_center_width", `${newCenter}px`);
      localStorage.setItem("dn_panel_right_width", `${newRight}px`);
    }, panelCenter, panelRight);

    function setupResizer(resizer, onResize, leftElem, rightElem) {
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const startX = e.clientX;
        const startLeftWidth = leftElem.getBoundingClientRect().width;
        const startRightWidth = rightElem.getBoundingClientRect().width;

        resizer.classList.add("is-resizing");
        document.body.style.cursor = "col-resize";
        document.body.style.userSelect = "none";

        const onMouseMove = (moveEvent) => {
          onResize(moveEvent, startX, startLeftWidth, startRightWidth);
        };

        const onMouseUp = () => {
          resizer.classList.remove("is-resizing");
          document.body.style.removeProperty("cursor");
          document.body.style.removeProperty("user-select");
          document.removeEventListener("mousemove", onMouseMove);
          document.removeEventListener("mouseup", onMouseUp);
        };

        document.addEventListener("mousemove", onMouseMove);
        document.addEventListener("mouseup", onMouseUp);
      });
    }
  }

  // --- Tab switching ---
  document.querySelectorAll(".tab-bar").forEach((bar) => {
    bar.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab-btn");
      if (!btn) return;
      const targetId = btn.dataset.target;
      const container = bar.parentElement;

      bar.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      container.querySelectorAll(":scope > .tab-pane").forEach((p) => p.classList.remove("active"));

      btn.classList.add("active");
      const pane = container.querySelector(`#${targetId}`);
      if (pane) pane.classList.add("active");

      if (targetId === "task-preview-pane") {
        renderTaskPreview();
      } else if (targetId === "note-preview-pane") {
        renderNotePreview();
      } else if (targetId === "mtg-preview-pane") {
        renderMtgPreview();
      } else if (targetId === "memo-preview-pane") {
        renderMemoPreview();
      }
    });
  });

  // --- Markdown rendering ---
  function renderMarkdown(text) {
    if (typeof marked !== "undefined") {
      const renderer = new marked.Renderer();
      const originalLink = renderer.link.bind(renderer);
      renderer.link = function (token) {
        const html = originalLink(token);
        if (!html.includes('target=')) {
          return html.replace('<a ', '<a target="_blank" rel="noopener noreferrer" ');
        }
        return html;
      };
      marked.setOptions({ breaks: true, gfm: true, renderer });
      return marked.parse(text);
    }
    return linkify(text);
  }

  // --- Storage (notes) ---
  let notesCache = {};

  async function loadAllNotes() {
    try {
      const res = await fetch(`${API_BASE}/api/notes`);
      const data = await res.json();
      notesCache = data.notes || {};
      clearError();
      return notesCache;
    } catch {
      showError("サーバーに接続できません。node server.js が起動しているか確認してください。");
      return notesCache;
    }
  }

  function getAllNotes() { return notesCache; }
  function getNoteForDate(date) { return notesCache[date] || ""; }

  async function saveNoteForDate(date, text) {
    try {
      const response = await fetch(`${API_BASE}/api/notes/${date}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      });
      if (!response.ok) throw new Error("Save failed");
      clearError();
      return true;
    } catch (e) {
      showError("ノートの保存に失敗しました。サーバーが停止している可能性があります。");
      return false;
    }
  }

  // --- Storage (tasks) ---
  async function loadTasksFromFile() {
    try {
      const res = await fetch(`${API_BASE}/api/tasks`);
      const { content } = await res.json();
      clearError();
      return content || "";
    } catch {
      showError("サーバーに接続できません。node server.js が起動しているか確認してください。");
      return "";
    }
  }

  async function saveTasksToFile(text) {
    try {
      await fetch(`${API_BASE}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      });
      clearError();
    } catch (e) {
      showError("タスクの保存に失敗しました。サーバーが停止している可能性があります。");
    }
  }

  // --- Storage (memo) ---
  async function loadMemoFromFile() {
    try {
      const res = await fetch(`${API_BASE}/api/memo`);
      const { content } = await res.json();
      clearError();
      return content || "";
    } catch {
      showError("サーバーに接続できません。node server.js が起動しているか確認してください。");
      return "";
    }
  }

  async function saveMemoToFile(text) {
    try {
      await fetch(`${API_BASE}/api/memo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      });
      clearError();
    } catch (e) {
      showError("メモの保存に失敗しました。サーバーが停止している可能性があります。");
    }
  }

  // --- Projects API ---
  async function loadProjects() {
    try {
      const res = await fetch(`${API_BASE}/api/projects`);
      const data = await res.json();
      if (data.basePath) tasksBasePath = data.basePath;
      return data.projects || [];
    } catch {
      showError("サーバーに接続できません。node server.js が起動しているか確認してください。");
      return [];
    }
  }

  // --- Date helpers ---
  function formatDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function shiftDate(dateStr, days) {
    const d = new Date(dateStr + "T00:00:00");
    d.setDate(d.getDate() + days);
    return formatDate(d);
  }

  function formatDisplayDate(dateStr) {
    const d = new Date(dateStr + "T00:00:00");
    const days = ["日", "月", "火", "水", "木", "金", "土"];
    return `${dateStr} (${days[d.getDay()]})`;
  }

  // --- Linkify ---
  function linkify(text) {
    const escaped = escapeHtml(text);
    const urlPattern = /(https?:\/\/[^\s<>"']+)/g;
    const filePattern = /((?:[a-zA-Z]:\\|\\\\)[^\s<>"']+)/g;
    let result = escaped.replace(urlPattern, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    result = result.replace(filePattern, (match) => {
      return `<a href="file:///${match.replace(/\\/g, "/")}" target="_blank">${match}</a>`;
    });
    return `<pre style="white-space:pre-wrap">${result}</pre>`;
  }

  function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
  }

  function replaceRange(editor, start, end, text) {
    editor.focus();
    editor.selectionStart = start;
    editor.selectionEnd = end;
    document.execCommand("insertText", false, text);
  }

  // --- Auto-saves ---
  let pendingNote = null;
  let noteSaveQueue = Promise.resolve();
  let noteRevision = 0;

  function flushNoteSave() {
    clearTimeout(saveTimer);
    if (!pendingNote) return;
    const { date, text, revision } = pendingNote;
    pendingNote = null;
    noteSaveQueue = noteSaveQueue.then(async () => {
      const saved = await saveNoteForDate(date, text);
      if (date === currentDate && revision === noteRevision) {
        saveStatus.textContent = saved ? `保存済 ${new Date().toLocaleTimeString("ja-JP")}` : "保存失敗（再編集で再試行）";
      }
    });
  }

  function scheduleSave() {
    if (pendingNote && pendingNote.date !== currentDate) flushNoteSave();
    clearTimeout(saveTimer);
    const text = NoteFormat.encode(mtgEditor.value, noteEditor.value);
    if (text.trim()) notesCache[currentDate] = text;
    else delete notesCache[currentDate];
    pendingNote = { date: currentDate, text, revision: ++noteRevision };
    saveStatus.textContent = "保存待ち";
    saveTimer = setTimeout(flushNoteSave, 500);
    renderTimeline();
  }

  function scheduleTaskSave() {
    if (taskSaveTimer) clearTimeout(taskSaveTimer);
    taskSaveStatus.textContent = "";
    taskSaveTimer = setTimeout(async () => {
      await saveTasksToFile(taskEditor.value);
      const now = new Date();
      taskSaveStatus.textContent = `data/task.md 保存済 ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    }, 500);
  }

  function scheduleMemoSave() {
    if (memoSaveTimer) clearTimeout(memoSaveTimer);
    memoSaveStatus.textContent = "";
    memoSaveTimer = setTimeout(async () => {
      await saveMemoToFile(memoEditor.value);
      const now = new Date();
      memoSaveStatus.textContent = `data/memo.md 保存済 ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    }, 500);
  }

  // --- Preview renderers ---
  function renderTaskPreview() {
    const text = taskEditor.value.trim();
    taskPreview.innerHTML = `<button class="copy-raw-btn" data-source="task">📋 Copy MD</button>` +
      (text ? renderMarkdown(text) : '<span style="color:#aaa">プレビューなし</span>');
  }

  function renderMtgPreview() {
    const text = mtgEditor.value.trim();
    mtgPreview.innerHTML = '<button class="copy-raw-btn" data-source="mtg">Copy MD</button>' +
      (text ? renderMarkdown(text) : '<span style="color:#aaa">- 10:00 タイトル [Meet](URL) の形式で入力</span>');
  }

  scheduleButton.addEventListener("click", async () => {
    const date = currentDate;
    const content = mtgEditor.value;
    flushNoteSave();
    scheduleButton.disabled = true;
    scheduleStatus.classList.remove("failed");
    scheduleStatus.textContent = `${date} 登録中…`;
    try {
      const response = await fetch(`${API_BASE}/api/schedule-meetings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ date, content }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "登録に失敗しました。");
      const count = (status) => data.results.filter((item) => item.status === status).length;
      const failures = data.results.filter((item) => item.status === "failed");
      scheduleStatus.textContent = `${date}: 新規 ${count("created")}件 / タイトル更新 ${count("updated")}件 / 変更なし ${count("unchanged")}件 / 失敗 ${failures.length}件` +
        failures.map((item) => `\n${item.title}: ${item.error}`).join("");
      if (count("skipped")) scheduleStatus.textContent += ` / 開始時刻経過によりスキップ ${count("skipped")}件`;
      if (!data.results.length) scheduleStatus.textContent = `${date}: 登録対象の未来のMTGはありません（過去の開始日時は無視しました）。`;
      const cleanup = data.cleanup || { deleted: 0, errors: [] };
      if (cleanup.deleted) scheduleStatus.textContent += ` / 過去タスク削除 ${cleanup.deleted}件`;
      if (cleanup.errors.length) scheduleStatus.textContent += `\n過去タスクの削除失敗: ${cleanup.errors.join("\n")}`;
      scheduleStatus.classList.toggle("failed", failures.length > 0 || cleanup.errors.length > 0);
    } catch (error) {
      scheduleStatus.textContent = `${date}: ${error.message}`;
      scheduleStatus.classList.add("failed");
    } finally {
      scheduleButton.disabled = false;
    }
  });

  function renderNotePreview() {
    const text = noteEditor.value.trim();
    notePreview.innerHTML = `<button class="copy-raw-btn" data-source="note">📋 Copy MD</button>` +
      (text ? renderMarkdown(text) : '<span style="color:#aaa">プレビューなし</span>');
  }

  function renderMemoPreview() {
    const text = memoEditor.value.trim();
    memoPreview.innerHTML = `<button class="copy-raw-btn" data-source="memo">📋 Copy MD</button>` +
      (text ? renderMarkdown(text) : '<span style="color:#aaa">プレビューなし</span>');
  }

  // Copy raw MD button handler
  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".copy-raw-btn");
    if (!btn) return;
    const source = btn.dataset.source;
    let rawText = "";
    if (source === "task") rawText = taskEditor.value;
    else if (source === "note") rawText = noteEditor.value;
    else if (source === "mtg") rawText = mtgEditor.value;
    else if (source === "memo") rawText = memoEditor.value;

    navigator.clipboard.writeText(rawText).then(() => {
      btn.textContent = "✓ Copied!";
      btn.classList.add("copied");
      setTimeout(() => {
        btn.textContent = "📋 Copy MD";
        btn.classList.remove("copied");
      }, 1500);
    });
  });

  // Convert selected HTML in preview to Markdown on copy
  function htmlToMarkdown(container) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!container.contains(range.startContainer) && !container.contains(range.endContainer)) {
      return null;
    }
    const fragment = range.cloneContents();
    const div = document.createElement("div");
    div.appendChild(fragment);
    div.querySelectorAll("a").forEach((a) => {
      const href = a.getAttribute("href") || "";
      const text = a.textContent || "";
      const md = text === href ? `<${href}>` : `[${text}](${href})`;
      a.replaceWith(md);
    });
    return div.textContent;
  }

  [taskPreview, notePreview, mtgPreview, memoPreview].forEach((preview) => {
    preview.addEventListener("copy", (e) => {
      const mdText = htmlToMarkdown(preview);
      if (mdText) {
        e.preventDefault();
        e.clipboardData.setData("text/plain", mdText);
      }
    });
  });

  // Slash menu caret positioning helper
  function getCaretCoordinates(textarea, position) {
    const mirror = document.createElement("div");
    const style = getComputedStyle(textarea);
    const props = [
      "fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing",
      "paddingTop", "paddingLeft", "paddingRight", "borderTopWidth", "borderLeftWidth",
      "boxSizing", "whiteSpace", "wordWrap", "overflowWrap",
    ];
    mirror.style.position = "absolute";
    mirror.style.visibility = "hidden";
    mirror.style.width = style.width;
    props.forEach((p) => (mirror.style[p] = style[p]));
    mirror.style.whiteSpace = "pre-wrap";
    mirror.style.wordWrap = "break-word";

    const text = textarea.value.substring(0, position);
    mirror.textContent = text;

    const span = document.createElement("span");
    span.textContent = textarea.value.substring(position) || ".";
    mirror.appendChild(span);

    document.body.appendChild(mirror);
    const top = span.offsetTop - textarea.scrollTop;
    const left = span.offsetLeft;
    document.body.removeChild(mirror);

    return { top, left };
  }

  function openSlashMenu(filter) {
    const query = filter.toLowerCase();
    slashFilteredProjects = query
      ? projects.filter((p) => p.toLowerCase().includes(query))
      : [...projects];

    if (slashFilteredProjects.length === 0) {
      closeSlashMenu();
      return;
    }

    slashSelectedIndex = 0;
    slashMenuOpen = true;

    const coords = getCaretCoordinates(taskEditor, taskEditor.selectionStart);
    const rect = taskEditor.getBoundingClientRect();
    const wrapRect = taskEditor.closest(".editor-wrap").getBoundingClientRect();

    slashMenu.style.top = (rect.top - wrapRect.top + coords.top + 22) + "px";
    slashMenu.style.left = Math.min(coords.left, 200) + "px";

    slashMenu.innerHTML =
      '<div class="slash-menu-header">📁 プロジェクト挿入</div>' +
      slashFilteredProjects
        .map(
          (name, i) =>
            `<div class="slash-menu-item ${i === 0 ? "selected" : ""}" data-index="${i}">
              <span class="slash-icon">📂</span>
              <span>${escapeHtml(name)}</span>
            </div>`
        )
        .join("");

    slashMenu.classList.add("open");
  }

  function closeSlashMenu() {
    slashMenuOpen = false;
    slashStartPos = -1;
    slashMenu.classList.remove("open");
    slashMenu.innerHTML = "";
  }

  function selectSlashItem(index) {
    const project = slashFilteredProjects[index];
    if (!project) return;

    const before = taskEditor.value.substring(0, slashStartPos);
    const after = taskEditor.value.substring(taskEditor.selectionStart);
    const link = `[Project](project://${encodeURIComponent(project)})`;
    const replaceStart = slashStartPos;
    const replaceEnd = taskEditor.selectionStart;

    closeSlashMenu();
    replaceRange(taskEditor, replaceStart, replaceEnd, link);

    const textStart = replaceStart + 1;
    const textEnd = textStart + "Project".length;
    taskEditor.selectionStart = textStart;
    taskEditor.selectionEnd = textEnd;

    scheduleTaskSave();
  }

  taskEditor.addEventListener("input", (e) => {
    scheduleTaskSave();

    const pos = taskEditor.selectionStart;
    const textBefore = taskEditor.value.substring(0, pos);
    const slashMatch = textBefore.match(/(?:^|[\s\n])\/([^\s\n]*)$/);

    if (slashMatch) {
      if (!slashMenuOpen) {
        slashStartPos = pos - slashMatch[1].length - 1;
      }
      openSlashMenu(slashMatch[1]);
    } else if (slashMenuOpen) {
      closeSlashMenu();
    }
  });

  taskEditor.addEventListener("keydown", (e) => {
    if (!slashMenuOpen) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      slashSelectedIndex = (slashSelectedIndex + 1) % slashFilteredProjects.length;
      updateSlashSelection();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      slashSelectedIndex = (slashSelectedIndex - 1 + slashFilteredProjects.length) % slashFilteredProjects.length;
      updateSlashSelection();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      selectSlashItem(slashSelectedIndex);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeSlashMenu();
    }
  });

  function updateSlashSelection() {
    slashMenu.querySelectorAll(".slash-menu-item").forEach((el, i) => {
      el.classList.toggle("selected", i === slashSelectedIndex);
      if (i === slashSelectedIndex) {
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  slashMenu.addEventListener("click", (e) => {
    const item = e.target.closest(".slash-menu-item");
    if (item) {
      selectSlashItem(parseInt(item.dataset.index, 10));
    }
  });

  taskEditor.addEventListener("blur", () => {
    setTimeout(() => {
      if (!linkOverlay.classList.contains("open")) {
        closeSlashMenu();
      }
    }, 200);
  });

  // Link dialog
  function openLinkDialog(editor, bracketPos) {
    linkTargetEditor = editor;
    linkBracketPos = bracketPos;

    const selectedText = editor.value.substring(editor.selectionStart, editor.selectionEnd);
    linkTextInput.value = selectedText || "";
    linkUrlInput.value = "";

    linkOverlay.classList.add("open");
    linkTextInput.focus();
  }

  function closeLinkDialog() {
    linkOverlay.classList.remove("open");
    linkTargetEditor = null;
    linkBracketPos = -1;
  }

  function insertLink() {
    const text = linkTextInput.value.trim();
    const url = linkUrlInput.value.trim();
    if (!url) return;

    const displayText = text || url;
    const link = `[${displayText}](${url})`;

    const editor = linkTargetEditor;
    const bPos = linkBracketPos;

    closeLinkDialog();
    replaceRange(editor, bPos, bPos + 1, link);

    if (editor === taskEditor) {
      scheduleTaskSave();
    } else if (editor === noteEditor || editor === mtgEditor) {
      scheduleSave();
    } else if (editor === memoEditor) {
      scheduleMemoSave();
    }
  }

  linkInsertBtn.addEventListener("click", insertLink);
  linkCancelBtn.addEventListener("click", () => {
    closeLinkDialog();
    if (linkTargetEditor) linkTargetEditor.focus();
  });

  linkOverlay.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      insertLink();
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeLinkDialog();
      if (linkTargetEditor) linkTargetEditor.focus();
    }
  });

  linkOverlay.addEventListener("click", (e) => {
    if (e.target === linkOverlay) {
      closeLinkDialog();
      if (linkTargetEditor) linkTargetEditor.focus();
    }
  });

  [taskEditor, noteEditor, mtgEditor, memoEditor].forEach((editor) => {
    if (!editor) return;
    editor.addEventListener("keydown", (e) => {
      if (e.key === "[" && !e.ctrlKey && !e.altKey && !e.metaKey && !slashMenuOpen) {
        const pos = editor.selectionStart;
        const textBefore = editor.value.substring(0, pos);
        const atWordBoundary = pos === 0 || /[\s\n]/.test(textBefore[pos - 1]);

        if (atWordBoundary) {
          setTimeout(() => {
            openLinkDialog(editor, editor.selectionStart - 1);
          }, 0);
        }
      }
    });
  });

  // Snippet menu
  const snippetMenu = document.getElementById("snippet-menu");
  let snippetMenuOpen = false;
  let snippetEditor = null;
  let snippetInsertPos = -1;
  let snippetSelectedIndex = 0;

  const SNIPPETS = [
    {
      icon: "▶",
      label: "Toggle",
      desc: "折りたたみ",
      insert(editor, pos) {
        const before = editor.value.substring(0, pos);
        const after = editor.value.substring(pos);
        const isNested = /(\n\s*<\/summary>\s*\n[\s\S]*)$/.test(before) &&
                         /^\s*\n\s*<\/details>/.test(after);
        const style = isNested ? ` style="margin-left: 1em;"` : "";
        const snippet = `<details${style}>\n<summary></summary>\n\n\n</details>`;
        replaceRange(editor, pos, pos, snippet);
        const cursorPos = pos + `<details${style}>\n<summary>`.length;
        editor.selectionStart = editor.selectionEnd = cursorPos;
      },
    },
    {
      icon: "•",
      label: "箇条書き",
      desc: "リスト",
      insert(editor, pos) {
        const snippet = `* \n* \n* `;
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + 2;
      },
    },
    {
      icon: "☑",
      label: "チェックリスト",
      desc: "タスクリスト",
      insert(editor, pos) {
        const snippet = `- [ ] \n- [ ] \n- [ ] `;
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + 6;
      },
    },
    {
      icon: "▦",
      label: "表",
      desc: "テーブル",
      insert(editor, pos) {
        const snippet = `| 列1 | 列2 | 列3 |\n|------|------|------|\n|  |  |  |`;
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + 2;
      },
    },
    {
      icon: "─",
      label: "区切り線",
      desc: "水平線",
      insert(editor, pos) {
        const snippet = `---\n`;
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + snippet.length;
      },
    },
    {
      icon: "｛",
      label: "コードブロック",
      desc: "```code```",
      insert(editor, pos) {
        const snippet = "```\n\n```";
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + 4;
      },
    },
    {
      icon: "＞",
      label: "引用",
      desc: "blockquote",
      insert(editor, pos) {
        const snippet = `> `;
        replaceRange(editor, pos, pos, snippet);
        editor.selectionStart = editor.selectionEnd = pos + 2;
      },
    },
  ];

  function openSnippetMenu(editor, pos) {
    snippetEditor = editor;
    snippetInsertPos = pos;
    snippetSelectedIndex = 0;
    snippetMenuOpen = true;

    const rect = editor.getBoundingClientRect();
    const coords = getCaretCoordinates(editor, editor.selectionStart);
    snippetMenu.style.top = (rect.top + coords.top + 24) + "px";
    snippetMenu.style.left = (rect.left + Math.min(coords.left, 200)) + "px";

    snippetMenu.innerHTML =
      SNIPPETS.map((s, i) =>
        `<div class="snippet-menu-item ${i === 0 ? "selected" : ""}" data-index="${i}">
          <span class="snippet-icon">${s.icon}</span>
          <span class="snippet-label">${s.label}</span>
          <span class="snippet-desc">${s.desc}</span>
        </div>`
      ).join("");

    snippetMenu.classList.add("open");
  }

  function closeSnippetMenu() {
    snippetMenuOpen = false;
    snippetEditor = null;
    snippetInsertPos = -1;
    snippetMenu.classList.remove("open");
  }

  function selectSnippetItem(index) {
    const item = SNIPPETS[index];
    if (!item) return;
    const editor = snippetEditor;
    const pos = snippetInsertPos;
    closeSnippetMenu();
    item.insert(editor, pos);

    if (editor === taskEditor) {
      scheduleTaskSave();
    } else if (editor === noteEditor || editor === mtgEditor) {
      scheduleSave();
    } else if (editor === memoEditor) {
      scheduleMemoSave();
    }
  }

  snippetMenu.addEventListener("click", (e) => {
    const el = e.target.closest(".snippet-menu-item");
    if (el) selectSnippetItem(parseInt(el.dataset.index, 10));
  });

  [taskEditor, noteEditor, mtgEditor, memoEditor].forEach((editor) => {
    if (!editor) return;
    editor.addEventListener("keydown", (e) => {
      if (snippetMenuOpen && snippetEditor === editor) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          snippetSelectedIndex = (snippetSelectedIndex + 1) % SNIPPETS.length;
          updateSnippetSelection();
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          snippetSelectedIndex = (snippetSelectedIndex - 1 + SNIPPETS.length) % SNIPPETS.length;
          updateSnippetSelection();
        } else if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          selectSnippetItem(snippetSelectedIndex);
        } else if (e.key === "Escape") {
          e.preventDefault();
          closeSnippetMenu();
        }
        return;
      }

      if (e.key === "<" && !e.ctrlKey && !e.altKey && !e.metaKey && !slashMenuOpen) {
        const pos = editor.selectionStart;
        const textBefore = editor.value.substring(0, pos);
        const atWordBoundary = pos === 0 || /[\s\n]/.test(textBefore[pos - 1]);

        if (atWordBoundary) {
          setTimeout(() => {
            const insertPos = editor.selectionStart - 1;
            replaceRange(editor, insertPos, insertPos + 1, "");
            openSnippetMenu(editor, insertPos);
          }, 0);
        }
      }
    });
  });

  function updateSnippetSelection() {
    snippetMenu.querySelectorAll(".snippet-menu-item").forEach((el, i) => {
      el.classList.toggle("selected", i === snippetSelectedIndex);
      if (i === snippetSelectedIndex) el.scrollIntoView({ block: "nearest" });
    });
  }

  document.addEventListener("click", (e) => {
    if (snippetMenuOpen && !snippetMenu.contains(e.target)) {
      closeSnippetMenu();
    }
  });

  // Auto-continue list bullets
  [taskEditor, noteEditor, mtgEditor, memoEditor].forEach((editor) => {
    if (!editor) return;
    editor.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;

      const pos = editor.selectionStart;
      const text = editor.value;
      const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
      const line = text.substring(lineStart, pos);

      const match = line.match(/^(\s*)([\*\-\+])\s/);
      if (!match) return;

      const content = line.substring(match[0].length);
      if (content.trim() === "") {
        e.preventDefault();
        replaceRange(editor, lineStart, pos, "");
        return;
      }

      e.preventDefault();
      const indent = match[1];
      const bullet = match[2];
      const insertion = `\n${indent}${bullet} `;
      replaceRange(editor, pos, pos, insertion);
    });
  });

  // Intercept project:// links
  document.addEventListener("click", (e) => {
    const link = e.target.closest("a");
    if (!link) return;

    const href = link.getAttribute("href") || "";
    if (href.startsWith("project://")) {
      e.preventDefault();
      const folder = decodeURIComponent(href.replace("project://", ""));
      fetch(`${API_BASE}/api/open-folder`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder }),
      }).catch((err) => console.error("Failed to open folder:", err));
    }
  });

  // Timeline rendering
  function renderTimeline() {
    const data = getAllNotes();
    const dates = Object.keys(data).sort().reverse();

    if (dates.length === 0) {
      timeline.innerHTML = '<div style="text-align:center;color:#aaa;padding:20px;">記録はまだありません</div>';
      return;
    }

    timeline.innerHTML = dates.map((date) => {
      const text = NoteFormat.display(data[date]);
      const lineCount = text.split("\n").length;
      const firstLine = text.split("\n")[0].substring(0, 50);
      const isOpen = openDates.has(date);
      const isActive = date === currentDate;

      return `
        <div class="timeline-entry" data-date="${date}">
          <div class="timeline-header ${isOpen ? "open" : ""} ${isActive ? "active" : ""}">
            <span class="timeline-toggle">▶</span>
            <span class="timeline-date">${formatDisplayDate(date)}</span>
            <span class="timeline-summary">${lineCount}行 | ${escapeHtml(firstLine)}${text.split("\n")[0].length > 50 ? "…" : ""}</span>
            <button class="timeline-edit-btn" data-date="${date}">編集</button>
          </div>
          <div class="timeline-content md-rendered ${isOpen ? "open" : ""}">${renderMarkdown(text)}</div>
        </div>
      `;
    }).join("");
  }

  // Rendering
  function render() {
    dateInput.value = currentDate;
    editorDateLabel.textContent = formatDisplayDate(currentDate);
    const note = getNoteForDate(currentDate);
    const sections = NoteFormat.decode(note);
    noteEditor.value = sections.tasks;
    mtgEditor.value = sections.mtg;
    saveStatus.textContent = "";
    renderMtgPreview();
    renderNotePreview();
    renderTimeline();
  }

  function switchToDate(date) {
    flushNoteSave();
    currentDate = date;
    render();
    const noteArea = noteEditor.closest(".editor-area");
    noteArea.querySelector('.tab-btn[data-target="note-edit-pane"]').click();
    noteEditor.focus();
  }

  // Event listeners
  mtgEditor.addEventListener("input", scheduleSave);
  noteEditor.addEventListener("input", scheduleSave);
  memoEditor.addEventListener("input", scheduleMemoSave);

  prevBtn.addEventListener("click", () => {
    flushNoteSave();
    currentDate = shiftDate(currentDate, -1);
    render();
  });

  nextBtn.addEventListener("click", () => {
    flushNoteSave();
    currentDate = shiftDate(currentDate, 1);
    render();
  });

  todayBtn.addEventListener("click", () => {
    flushNoteSave();
    currentDate = formatDate(new Date());
    render();
  });

  dateInput.addEventListener("change", () => {
    if (!dateInput.value) { dateInput.value = currentDate; return; }
    flushNoteSave();
    currentDate = dateInput.value;
    render();
  });

  timeline.addEventListener("click", (e) => {
    const editBtn = e.target.closest(".timeline-edit-btn");
    if (editBtn) {
      e.stopPropagation();
      switchToDate(editBtn.dataset.date);
      return;
    }

    const header = e.target.closest(".timeline-header");
    if (header) {
      const entry = header.closest(".timeline-entry");
      const date = entry.dataset.date;
      if (openDates.has(date)) {
        openDates.delete(date);
      } else {
        openDates.add(date);
      }
      renderTimeline();
    }
  });

  // Editor height persistence
  const heightKeys = {
    'task-editor': 'dn-height-task-editor',
    'mtg-editor': 'dn-height-mtg-editor',
    'mtg-preview': 'dn-height-mtg-preview',
    'note-editor': 'dn-height-note-editor',
    'memo-editor': 'dn-height-memo-editor',
    'note-preview-content': 'dn-height-note-preview',
  };

  function restoreEditorHeights() {
    for (const [id, key] of Object.entries(heightKeys)) {
      const saved = localStorage.getItem(key);
      if (!saved) continue;
      let el;
      if (id === 'note-preview-content') {
        el = document.querySelector('#note-preview-pane .preview-content');
      } else {
        el = document.getElementById(id);
      }
      if (el) el.style.height = saved;
    }
  }

  function observeEditorHeights() {
    const targets = [
      { el: document.getElementById('task-editor'), key: heightKeys['task-editor'] },
      { el: mtgEditor, key: heightKeys['mtg-editor'] },
      { el: mtgPreview, key: heightKeys['mtg-preview'] },
      { el: document.getElementById('note-editor'), key: heightKeys['note-editor'] },
      { el: document.getElementById('memo-editor'), key: heightKeys['memo-editor'] },
      { el: document.querySelector('#note-preview-pane .preview-content'), key: heightKeys['note-preview-content'] },
    ];
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const t = targets.find(t => t.el === entry.target);
        if (t && t.el.offsetHeight > 0) localStorage.setItem(t.key, t.el.style.height || (t.el.offsetHeight + 'px'));
      }
    });
    targets.forEach(t => { if (t.el) ro.observe(t.el); });
  }

  // Init
  async function init() {
    initResizablePanes();
    restoreEditorHeights();
    projects = await loadProjects();

    await loadAllNotes();

    const taskContent = await loadTasksFromFile();
    taskEditor.value = taskContent;

    const memoContent = await loadMemoFromFile();
    memoEditor.value = memoContent;

    render();
    renderTaskPreview();
    renderNotePreview();
    renderMemoPreview();
    observeEditorHeights();
  }

  init();
})();