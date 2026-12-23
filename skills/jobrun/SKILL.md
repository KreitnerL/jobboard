---
name: jobrun
description: Register long-running jobs (local scripts, background processes, Slurm jobs, tuning sweeps, rollouts, training, evaluation) with the jobrun CLI so the user can follow progress, rate and ETA on their Job Board dashboard without asking. Use whenever launching a command expected to run longer than ~2 minutes, submitting sbatch jobs, starting several related runs, or when the user asks how a running job is doing. Every job must show a progress bar; read this before launching.
---

# jobrun

The user follows every long job on a dashboard fed by `jobrun`. An unregistered job is invisible; a job without a
progress bar shows no rate or ETA and is never flagged as stalled. **A launch is done only when the job is
registered, its progress bar shows, and a watch is armed.**

## Launch

1. Run every command expected to take more than ~2 minutes through `jobrun run`, submit Slurm jobs with
   `jobrun sbatch`, adopt running ones with `jobrun track` (`jobrun untracked` lists your Slurm jobs that are not on
   the board). If `jobrun` is not installed, tell the user the job runs unmonitored and point to
   `curl -fsSL https://github.com/KreitnerL/jobboard/releases/download/v0.13.1/install.sh | sh`.
2. One job per independently running process, each with a short, specific `--name` (variant, dataset, N).
3. `--group` only jobs launched together as **one batch of the same kind**: variants of one sweep, seeds or folds of
   one config, the configs of one ablation table. A group is one dashboard row (summed progress, the ETA of its
   slowest job, one notification), and `stop --group` / `wait --group` act on all of it.
   - Name it after the batch, with a date: `"lr sweep 2026-11-24"`, never `"myproject"` or `"experiments"`.
   - New launch, new group. Join an existing group only to fill a gap in that same batch (a re-run of a crashed
     variant, a forgotten seed); a follow-up evaluation or a re-run with changed settings gets its own. If unsure,
     start a new group. A single job needs none.
4. Structure multi-step work:
   - Phases of one script: it prints `JOBRUN_STAGE <name> i/n` before each phase; progress and ETA are per stage.
   - Dependent commands: one job each, chained with `--after <id or name>`; the job starts only if its dependency
     succeeded. Never write polling loops (`while pgrep ...`).
   - Several workers (local and/or Slurm) working through one shared list: a **pool**, each worker launched with
     `--pool "<list> <date>"`. The pool is one row with one bar for the whole list, read from
     `JOBRUN_PROGRESS done/total` lines about the whole list, or from workers printing `JOBRUN_ITEM <label>` per
     finished item, counted against `jobrun pool NAME --total N`. Let every worker print the whole-list line, Slurm
     workers too, not only one: once the only reporter ends, the count stands still. If the workers cannot, add a
     member that only reports: `jobrun run --pool NAME --role monitor -- CMD`. `--after`, `wait --any` and `stop` on
     the pool act on all its workers. A pool that ends "done" with items left: check the list before the next step.
5. Before jobs that need many cores, much RAM or a GPU, check `jobrun res` (use and reservations per node and job);
   to pick a Slurm node, `jobrun cluster [-j]`. Give each job outside Slurm a budget when its size is known: the
   program prints `JOBRUN_BUDGET cpus=N mem=96G gpus=1` (any subset), or pass `--cpus/--mem/--gpus` at launch.

## Progress bar

6. Before launching, decide what the bar counts (trials, cases, epochs, files, tests) and where jobrun reads it:
   - jobrun detects tqdm bars (`12/100 [`), counters `[12/100]` and `JOBRUN_PROGRESS 12/100` lines. Rely on this
     only for output you have seen.
   - Any other counter, or one line per finished unit: pass a regex written from one log line.

     | Log line | Option |
     |---|---|
     | `processing (00336/00490) case.nii.gz` | `--progress-regex 'processing \((?P<done>\d+)/(?P<total>\d+)\)'` |
     | `Trial 37 completed` (out of order) | `--count-regex 'Trial \d+ completed' --total 100` |
     | pytest `[ 42%]` | `--progress-regex '\[\s*(?P<done>\d+)%\]' --total 100` |
     | one `saved <file>` line per output | `--count-regex '^saved ' --total N` |

   - Code you write yourself (a shell loop, a one-off script): print `JOBRUN_PROGRESS $i/$n` in its loop (at most
     every ~10 s in fast loops), and `JOBRUN_PROGRESS 0/$n` before it. For a program the user runs repeatedly,
     propose adding the line to it.
   - Whenever you know the total at launch, pass `--total N` too, whatever reads the progress: the bar then shows
     `0/N` from the start instead of appearing only with the first finished unit.
   - Progress written to another file: `run --progress-file FILE`. Slurm (tqdm writes to stderr):
     `sbatch --log '/path/%x-%j.err'`.

   Only work with no countable unit (one solver call, a compile, a binary that prints nothing) may run without a
   bar; then tell the user "no progress bar: <reason>". Not having looked at the output, or the work having stages,
   is no reason.
7. Check the bar once the first units should be done (usually 1-2 minutes; Slurm: once the job started):
   `jobrun ls` must show `done/total` under PROGRESS. If it is empty, read `jobrun log ID` and fix the running job
   with `jobrun edit ID --progress-regex '...'` (or `--count-regex '...' --total N`); edit never touches the command
   and rescans the whole log. If the first unit takes long, arm a background `sleep 300; jobrun show ID` and check
   when it wakes you.

## After launch

8. Tell the user the job id (or group) and what the bar counts ("progress: 490 images").
9. Arm a watch for every job whose result you will report or act on: `jobrun wait --any ID [ID ...]` (or
   `--any --group G`) as your own background command (Claude Code: Bash with `run_in_background`). It returns on the
   first job that ends, reports a `JOBRUN_EVENT` or stalls. Report or act, then re-arm with the printed
   `rearm: jobrun wait --any ... --since T` line verbatim, so nothing that happened meanwhile is missed. Never use a
   plain `jobrun wait A B`: it returns only after the last job and hides an early crash. A job never notifies the
   session by itself; if you cannot run background commands, tell the user you will not notice its end.
10. A program that keeps running when part of its work fails should print `JOBRUN_EVENT error <message>` (or
    `warn`): the job is marked degraded, the user notified, and the watch wakes. Propose adding such a line where a
    program only logs its failures.
11. Check on jobs with `jobrun ls` / `jobrun show ID` instead of reading logs. Fix a registration (name, group,
    `--after`, stages, progress options, budget, pool) with `jobrun edit ID ...`; it never touches the running
    command. Do not stop or remove jobs you did not start unless the user asks.

## Commands

```bash
jobrun run --name NAME [--group G] [--after JOB] [--pool P] [progress options] [--cpus N] -- CMD ...
jobrun sbatch --name NAME [--group G] [--after JOB] [--log PATTERN] -- SBATCH_ARGS... SCRIPT
jobrun track --pid PID [--log FILE] | --slurm ID
jobrun ls | show ID | log ID [-f] | res | cluster [-j] | wait --any ID... | edit ID ... | stop ID | stop --group G | rm ID
```

Rarer options (`--fg`, `--stages`, `--stage-at`, `--role monitor`, ...): `jobrun <command> --help`.

```bash
# A sweep: one group, progress = completed trials; then the watch, as a background command
for v in small base large; do
  jobrun run --group "tuning 2026-11-02" --name "$v" --count-regex 'Trial \d+ completed' --total 100 \
    -- python tune.py --variant "$v"
done
jobrun wait --any --group "tuning 2026-11-02"
```
