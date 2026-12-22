# Side Note

A student-built prototype that uses a webcam to note when someone's head and eyes leave the screen during an online exam. It keeps a log of moments for a person to look at.

**It cannot tell cheating from thinking, and it has not been tested on real exams.** Please do not use it to grade or discipline anyone.

## What I learned building it

The first version called every simulated honest student suspicious, more than 80 times in 10 minutes. It counted video frames instead of seconds, and its zones were narrower than the tracker's own error. The current rules use seconds, need the head to turn as well as the eyes, and flag 1 simulated honest student in 200. The method and its limits are in [docs/FALSE_ALARMS.md](docs/FALSE_ALARMS.md).

## Run the web demo

```bash
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python run_server.py
```

| URL | Purpose |
|-----|---------|
| http://localhost:8000/demo.html | The demo |
| http://localhost:8000/sessions.html | Saved sessions (needs the instructor key) |

The server makes a key the first time it runs and keeps it in `data/instructor_key.txt`. It listens only on your own computer unless you set `SIDENOTE_HOST=0.0.0.0`.

## Run the desktop app

It needs Python 3.12 or earlier, because newer MediaPipe releases dropped the part it uses.

```bash
pip install -r requirements-desktop.txt
python main.py
```

Press `r` after moving your chair or camera, and `q` to quit. It uses the same time limits as the web demo, but it reads head direction only, because it does not know where your screen is. The rules are tested. The camera part has only been run on a still photo so far.

## Test

```bash
pip install -r requirements-dev.txt
python -m pytest tests
node --test tests/detector.test.js
node scripts/simulate_false_alarms.js
```

## Privacy

- The camera picture is processed in the browser.
- Up to 8 small snapshots of flagged moments stay in the tab. The server never receives them.
- The server stores the name typed in, the calibration result and the log. An instructor can delete a session.

## Credits

Gaze tracking is [WebGazer.js](https://webgazer.cs.brown.edu/) by the Brown WebGazer Team, licensed under GPLv3. Companies valued under $1M may use it under LGPLv3. Face and hand tracking is [MediaPipe](https://github.com/google-ai-edge/mediapipe), Apache 2.0.
