# Project verification

- The application lives in `app/` and uses Node.js standard modules without npm dependencies.
- Run automated tests from the repository root: `node --test app/app.test.js app/server.test.js app/scheduler.test.js app/inbox.test.js relay/worker.test.mjs`.
- `scheduler.test.js` invokes `schedule-meetings.test.ps1` on Windows with a mock COM service; it does not create Windows tasks. This test is skipped on other platforms.
- Syntax checks: `node --check app/app.js`, `node --check app/server.js`, `node --check app/note-format.js`, `node --check app/scheduler.js`, `node --check app/inbox-server.js`, `node --check app/webauthn.js`, `node --check app/inbox-ui.js`, `node --check relay/src/worker.mjs`, `node --check relay/public/e2e-crypto.js`, and `node --check relay/public/personal.js`.
- Existing application files use CRLF. To check diffs without treating CRLF as trailing whitespace: `git -c core.whitespace=cr-at-eol diff --check`.
- Actual Windows task creation, execution, or deletion requires explicit confirmation. Keep automated verification isolated from real Task Scheduler tasks and user note files.
- Starting the server or submitting schedules runs automatic cleanup: at 50 expired managed tasks, all eligible expired tasks in `\DailyNotes` are deleted. Do not start the real server as part of automated verification; use the COM mocks. Running tasks and tasks whose name/action/identity do not match this application are protected.
- `app/inbox.test.js` runs the relay Worker in-process with an in-memory KV mock; it never contacts Cloudflare. Do not deploy the relay (`wrangler deploy`) or modify its KV as part of automated verification.
