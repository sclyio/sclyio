# Secure Test

Proctored online tests for Science Olympiad invitationals, team tryouts and mock competitions.

It is a plain website: static HTML, CSS and JavaScript pages served by a small Node.js server, with SQLite for storage. The only dependencies are for the automatic AI review of webcam recordings: ONNX Runtime and a bundled copy of ffmpeg.

## Quick start

Requires Node.js 22.13 or newer (uses the built-in `node:sqlite`).

```bash
npm install          # ONNX Runtime + ffmpeg, for AI review
npm start            # http://localhost:3000
npm run dev          # same, restarts on file changes
npm test             # API tests
```

Data (the database, webcam recordings and question images) goes in `./data`. Set `DATA_DIR` to put it somewhere else.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` | Database, recordings and images |
| `NODE_ENV=production` | off | Sets `Secure` cookies and HSTS. Use it behind HTTPS. |
| `TRUST_PROXY=1` | off | Read the client IP from `X-Forwarded-For` (behind a reverse proxy) |
| `AI_REVIEW=off` | on | Turn off the automatic scan of recordings |
| `REVIEW_FPS` | `1` | Video frames scanned per second of recording |
| `FFMPEG_PATH` | bundled | Use a different ffmpeg binary |

**Run it over HTTPS in production.** Browsers allow webcam access only on HTTPS (or `localhost`).

## Accounts and roles

| Account | Can do |
|---|---|
| Tournament director | Create **invitationals**; add events, teams and supervisors; edit and grade every event; see overall standings |
| Coach / captain | The same, for **team tryouts** and **mock competitions** |
| Event supervisor | Write the test and grade submissions for the events they are assigned to |
| Competitor | No account. Joins with their team's code and their own name |

- Supervisors are assigned **by email**, so you can add them before they sign up. They see their events on the dashboard once they create an account with that email.
- Each team (or, in a tryout, each participant) gets an 8-character **join code**. "New code" replaces a leaked code and signs out everyone using the old one.
- Partners share **one test per team per event**. The timer starts when the first partner starts. They see each other's answers (synced every 5 seconds), and either can submit. Each partner has their own webcam recording and integrity log.

## Test flow

1. The admin adds events and teams, and assigns supervisors.
2. The supervisor writes the test: multiple choice (auto-graded), short answer (auto-graded against accepted answers, not case sensitive) or free response (graded by hand). Questions can have an image.
3. The supervisor **opens** the test. Competitors go to `/take`, enter their code and name, and start.
4. The supervisor watches **Results & grading**: status, score, time away and flags for each team, updated every 15 seconds.
5. They grade free-response answers and review each submission's log and recordings. They can override any score, or **give more time** after a technical problem.
6. **Closing** the test stops further saving. **Standings** add up event ranks (lower is better; not taking an event counts as last + 1).

## Security controls

On the exam page (`public/js/exam.js`):

| Requirement | How |
|---|---|
| Full screen | The test only shows in full screen. Leaving covers the test until the student returns, and is logged. |
| Time out of the browser | Tab switches, app switches and window blur cover the test and are logged with how long they lasted. If the page goes silent (closed, offline, laptop asleep), the server logs the gap from missed 5-second heartbeats. |
| No copy/paste | Copy, cut, paste, right-click, drag-and-drop, select-all, print, save and view-source shortcuts are blocked and logged. Test text cannot be selected. |
| Screenshots | Print Screen, Cmd+Shift+3/4/5/6 and Win+Shift+S are logged. The test is hidden while Cmd/Win+Shift is held, and whenever the window loses focus. Printing shows a blank page. Every screen has a watermark with the student's name, team and event. |
| Webcam | Camera and microphone are required to start. They are recorded the whole time and uploaded every 5 seconds, so a crash loses at most a few seconds. If the camera stops, the test is covered until it is back on. |
| Other | A second display is detected where the browser reports it (Chrome/Edge). Leaving or reloading the page is logged. |

### AI review of recordings

After a test ends, the server scans each webcam recording automatically. Nothing extra runs on students' computers during the test.

| Finding | How it is found | Shown if it lasts |
|---|---|---|
| No face visible | No face detected (student left, turned fully away, or camera covered) | 5 s or more |
| More than one face | A second face of real size in view | 2 s or more |
| Head turned away | The nose is well off-center between the eyes (about a 40° turn or more) | 8 s or more |
| Talking or sound | Audio well above that clip's own quiet level | 4 s or more |

- **When:** a clip is scanned once its test is submitted (or past its deadline) and no video has arrived for a minute. Results normally appear within a few minutes. If "Give more time" lets a clip grow, it is scanned again.
- **Speed:** about 10 ms per frame on a laptop CPU. At the default of 1 frame per second, an hour of video takes well under a minute, plus decoding. Clips are scanned one at a time, in a background loop inside the server.
- **Where it shows:** the event's results list has an **AI flags** column. Each submission has an **AI review** section listing findings with their clock time, and a **Watch** button that plays that moment.
- **Seeking:** after the scan, each clip is also rewritten with a proper index, so it can be seeked in the player.
- **Models:** faces come from [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (OpenCV Zoo, MIT license, `models/`), run through ONNX Runtime. Sound uses a loudness measure, not speech recognition. No face data or audio transcript is stored, only the flags.
- **Limits:** findings are leads, not proof. A poster or photo on the wall can count as a second face. Looking down at scratch paper is not flagged, and eye direction is not tracked. Noise (a TV, a sibling) counts as sound. The head-turn threshold is a starting point: tune it in `src/review/classify.js` once you have real recordings. Never penalize a student from a flag without watching the video.

If ffmpeg or the model is missing, the site still works. Supervisors see a note that AI review is not running.

On the server:

- **The deadline is the server's.** Answers after the deadline (plus 30 seconds of slack) are refused, and an unfinished test counts as submitted at its deadline.
- **Answer keys never reach students.** Question images are served only to staff, and to teams while their test is in progress.
- Passwords are hashed with scrypt. Sessions are random tokens stored hashed, in `HttpOnly`, `SameSite=Strict` cookies. The API accepts only JSON request bodies. A strict Content Security Policy is set. Sign-in and code entry are rate-limited.
- Each supervisor sees only their own events, and each team only its own test. Permission checks are covered by `test/api.test.js`.

### Limits

A web page cannot fully control the computer it runs on. In particular:

- **Screenshots cannot be blocked outright.** Some tools (another device, OS tools started without a keyboard shortcut, some screen recorders) are invisible to the page. The watermark makes leaked images traceable.
- **A second device or a person off camera** can only be caught by watching the recording.
- Webcam clips are standard WebM files without a duration header, so seeking can be limited until a clip has played through. They play in Chrome, Edge and Firefox.
- Safari works for staff pages. Competitors should use Chrome, Edge or Firefox on a laptop or desktop. Phones are refused because they cannot do full screen.

These controls make cheating hard and visible. Supervisors make the final call from the log and the video.

## Project layout

```
server.js             HTTP server: static pages, security headers, /api routing
src/db.js             SQLite schema
src/api.js            All API routes and permission checks
src/scoring.js        Auto-grading and ranking
src/auth.js           Password hashing, tokens, join codes
src/review/           AI review: worker.js (queue), analyze.js (one clip),
                      face.js (YuNet detector), classify.js (rules and thresholds),
                      ffmpeg.js (frame and audio decoding)
models/               YuNet face model and its license
src/http.js           Request/response helpers and validation
public/*.html         Pages (one per screen)
public/js/*.js        One script per page; common.js has shared helpers
public/js/exam.js     The proctored test page
public/css/style.css  All styles
test/api.test.js      End-to-end API tests (node:test)
test/review.test.js   AI review: rules, a synthetic 30 s clip, and the worker
test/fixtures/        Public-domain portrait used to build the test clip
```

## Storage and privacy

Webcam video takes about 150 MB per student per hour (twice that after the AI review adds a seekable copy). Recordings are stored in `DATA_DIR/recordings`. They are deleted with their event or competition, and only staff of that event can watch them. Tell competitors and their families how long you keep recordings, and get consent where your school or league requires it.

Not affiliated with or endorsed by Science Olympiad, Inc.
