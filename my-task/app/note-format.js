((root) => {
  "use strict";
  function encode(mtg, tasks) {
    if (!mtg.trim() && !tasks.trim()) return "";
    let id = 0;
    while (`${mtg}\n${tasks}`.includes(`daily-notes-tasks:${id}`)) id++;
    return `<!-- daily-notes-v1:section-${id} -->\n${mtg}\n<!-- daily-notes-tasks:${id} -->\n${tasks}`;
  }

  function decode(text) {
    const match = text.match(/^<!-- daily-notes-v1:section-(\d+) -->\r?\n/);
    if (!match) return { mtg: "", tasks: text };
    const separator = new RegExp(`\\r?\\n<!-- daily-notes-tasks:${match[1]} -->\\r?\\n`);
    const boundary = separator.exec(text.slice(match[0].length));
    if (!boundary) return { mtg: "", tasks: text };
    const end = match[0].length + boundary.index;
    return { mtg: text.slice(match[0].length, end), tasks: text.slice(end + boundary[0].length) };
  }

  function display(text) {
    const { mtg, tasks } = decode(text);
    return [mtg.trim() ? `## MTG\n${mtg}` : "", tasks].filter(Boolean).join("\n\n");
  }

  const api = { encode, decode, display };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.NoteFormat = api;
})(globalThis);
