# How often does Side Note flag an honest student?

**The first detector flagged every simulated honest student. The current one flags 1 in 200.** This is a simulation, not a study of real people.

## The test

`scripts/simulate_false_alarms.js` creates 200 students who read and answer for 10 minutes. Their eyes stay on the page, except for a look at the keyboard about every 25 seconds, lasting 0.5 to 4 seconds. The gaze tracker is off by a set average error.

| Average tracker error | Commit `a9053cf`: students flagged | Median flags each | Median score | Now: students flagged | Median score |
|---|---|---|---|---|---|
| 60 px | 100% | 82 | 0 | 0.5% | 100 |
| 120 px | 100% | 86 | 0 | 0.5% | 100 |
| 180 px (the most the accuracy check allows) | 100% | 89 | 0 | 0.5% | 100 |

"Flagged" means at least one `suspicious` in 10 minutes. The window is 1440 × 900.

## Why the first version failed

- **It counted frames.** Twenty frames is two thirds of a second at 30 frames per second.
- **Its zones were smaller than its error.** The side zones were 43 px wide. The accuracy check passes a tracker that misses by up to 180 px.
- **Every flicker counted.** Going in and out of a zone added a new penalty each time.

## What changed

- Flags need seconds: 4.4 seconds out of 5.5 for a warning when looking down, and 8 out of 10 for suspicious. Looking to the side needs 2.4 out of 3 and 6.4 out of 8.
- Eyes alone never raise a warning. The head has to turn too, compared with that student's own resting position.
- The same signal within 10 seconds is one incident.

The desktop app (`attention_rules.py`) follows the same limits, using head direction alone. The simulation above covers the web version only.

## What this does not show

- The keyboard looks in the simulation are at most 4 seconds, and the time limits were lengthened after an earlier version failed this same test. A student who looks down for longer to think, or to work on paper, will be flagged.
- The head-turn limits (0.06 and 0.08) are starting guesses. They need recorded sessions.
- It misses eyes moving while the head stays still, and anything shorter than the limits.
- Nobody has measured whether it works equally well for people with glasses, different skin tones, tics, ADHD or low vision.

**Next step:** record at least 20 real sessions, with permission, using `EVAL_PROTOCOL.md`.
