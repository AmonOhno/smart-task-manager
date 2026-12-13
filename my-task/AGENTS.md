# Project verification

- The application lives in `app/` and uses Node.js standard modules without npm dependencies.
- Run automated tests from the repository root: `node --test app/app.test.js app/server.test.js app/scheduler.test.js relay/worker.test.mjs`.
- `scheduler.test.js` invokes `schedule-meetings.test.ps1` on Windows with a mock COM service; it does not create Windows tasks. This test is skipped on other platforms.
- Syntax checks: `node --check app/app.js`, `node --check app/server.js`, `node --check app/note-format.js`, and `node --check app/scheduler.js`.
- Existing application files use CRLF. To check diffs without treating CRLF as trailing whitespace: `git -c core.whitespace=cr-at-eol diff --check`.
- Actual Windows task creation, execution, or deletion requires explicit confirmation. Keep automated verification isolated from real Task Scheduler tasks and user note files.
- Starting the server or submitting schedules runs automatic cleanup: at 50 expired managed tasks, all eligible expired tasks in `\DailyNotes` are deleted. Do not start the real server as part of automated verification; use the COM mocks. Running tasks and tasks whose name/action/identity do not match this application are protected.
- `relay/` (Cloudflare Workers inbox) is independent of `app/`. `relay/worker.test.mjs` runs the Worker in-process with an in-memory KV mock and never contacts Cloudflare. Do not deploy (`wrangler deploy` or `node relay/deploy.mjs`) or modify the real KV as part of automated verification; `node relay/deploy.mjs --dry-run` is safe (tests + offline build check). Production deploys run from `.github/workflows/relay.yml` on push to main. Syntax checks: `node --check` on `relay/src/*.mjs` and `relay/public/*.js`.
