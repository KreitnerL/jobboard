<!-- Generated from ../README.md by scripts/bundle.js when the extension is packaged; edit that file. -->
**Coding agents are great at running experiments on their own, but it is easy to lose track of what they
started. jobboard keeps you in control: a lightweight live board in VS Code shows every CPU and GPU job, from any
agent and on any node of your cluster, with progress, ETA and resource use.**

jobboard is a **VS Code extension** (the Job Board) with two companions: the **`jobrun` command-line tool**,
which starts and tracks the jobs, and a **skill for coding agents** (Claude Code, Codex, Cursor, Copilot, ...), so
the jobs they start show up on the board too. One installer sets up all three, and asks about each:

```bash
curl -fsSL https://github.com/KreitnerL/jobboard/releases/download/v0.13.1/install.sh | sh
```

**Installed the extension from the VS Code Marketplace?** It works at once, with its own `jobrun` in VS Code's
terminals. Click **Set Up Terminal and Agents** in the empty Jobs view (or run **Job Board: Set Up jobrun for Terminal
and Agents** from the Command Palette) to use `jobrun` in every terminal and give your coding agents the skill, both in
the extension's version. More in [Install / Update](#install--update).

The board has two panels: **Jobs** lists the jobs with their progress, logs and problems; **Resources** shows every
node of your Slurm cluster and this machine (or, with the person button, only the nodes that run your jobs): what is
taken of its CPUs, RAM and GPUs, and every job on it, yours with what they use of their reservation. Right-click a
node or job there to copy an sbatch header or srun command for it.

<p align="center">
  <img src="https://github.com/KreitnerL/jobboard/raw/main/docs/jobboard.png" width="800" alt="The Job Board in VS Code: a sweep with a running and a waiting job, a stalled training job on a Slurm GPU node, finished jobs, and CPU, RAM and GPU use per node and per job">
</p>

- **No code changes.** Progress is read from the job's log: tqdm bars, `[12/100]` counters, or lines you count.
- **Anything that runs.** Local commands, processes that are already running, Slurm jobs.
- **Survives everything.** State lives in small files, not in the editor, so jobs stay tracked when VS Code
  closes, an SSH session drops or an agent's watcher dies.
- **Resources at a glance.** CPU, RAM, GPU and VRAM of the nodes your jobs run on, with what each job uses next
  to what it reserved, and with one click every node of your Slurm cluster, so you see where the next job fits.
- **Groups, pools, stages, dependencies.** Watch a whole sweep at once, let workers on several nodes share one
  list as a single job, see which stage of a pipeline a job is in, and chain jobs so one starts when the other has
  finished.
- **Tiny.** A single Python file that needs nothing beyond the standard library, plus a VS Code extension
  written in plain JavaScript.
- **Agent-friendly.** Comes with a skill, so Claude Code, Codex, Cursor or Copilot register every job they start.

## Install / Update

jobboard has three parts: the **`jobrun` command**, the **VS Code extension** (the Job Board) and the **skill**
that teaches your coding agents to use `jobrun`. The installer at the top installs version 0.13.1, the version of this
README, so that the command, the extension and the skill match it. For the newest release, or another one, take the
installer of that release:

```bash
curl -fsSL https://github.com/KreitnerL/jobboard/releases/latest/download/install.sh | sh   # the newest
curl -fsSL https://github.com/KreitnerL/jobboard/releases/download/vX.Y.Z/install.sh | sh   # version X.Y.Z
```

The installer starts the setup wizard (`jobrun setup`), which offers three steps, each of which you can skip:

1. **The `jobrun` command:** copied to `~/.local/share/jobboard/` and linked as `~/.local/bin/jobrun`. If that
   folder is not on your `PATH`, it offers to add it to your shell's rc file.
2. **The VS Code extension:** installed into `code`, `cursor`, `codium`, ... (whichever it finds). With
   Remote-SSH, run the installer on the remote host, where your jobs run.
3. **Your coding agents:** the jobrun [skill](https://github.com/KreitnerL/jobboard/blob/main/skills/jobrun/SKILL.md), in the format of the
   [Agent Skills](https://agentskills.io) standard, copied to the global skill folder of each agent you pick.
   The wizard lists the agents it finds on the machine, none selected; `--agents ID,...` names them directly:

   | Agent | ID | Skill folder | Instruction file |
   |---|---|---|---|
   | Claude Code | `claude-code` | `~/.claude/skills` | `~/.claude/CLAUDE.md` |
   | Codex | `codex` | `~/.agents/skills` | `~/.codex/AGENTS.md` |
   | Cursor | `cursor` | `~/.cursor/skills` | |
   | GitHub Copilot | `github-copilot` | `~/.copilot/skills` | |
   | Gemini CLI | `gemini-cli` | `~/.gemini/skills` | `~/.gemini/GEMINI.md` |
   | OpenCode | `opencode` | `~/.config/opencode/skills` | |
   | Windsurf | `windsurf` | `~/.codeium/windsurf/skills` | |

   Optionally, it also adds one line to the agent's global instruction file, so the agent uses jobrun on its own
   initiative: *"Launch every command expected to run longer than ~2 minutes through `jobrun` (see the jobrun
   skill)."*

Setup never overwrites files it did not create: an existing skill, command or instruction that mentions jobrun is
left alone.

**To update**, run the installer again: it fetches the latest release (or the one you name) and replaces the
command, the extension and the skills it installed before. Run it again also to add what you skipped.

Requires Linux and Python 3.9 or newer; nothing else.

## Development

```bash
(cd vscode && npx @vscode/vsce package -o jobboard.vsix) && ./install.sh --link   # install or update from this clone
python -m pytest -q tests   # about 3 min; with pytest-xdist and many cores, about 30 s:
python -m pytest -q -n 8 -m "not serial" tests && python -m pytest -q -m serial tests
```

The first line builds the extension from this clone and installs it with the clone's skill; with `--link`, the
`jobrun` command points at the clone, so edits to `jobrun.py` take effect at once. Run it again after changing the
extension. Packaging bundles `jobrun.py` and the skill into the extension (`vscode/scripts/bundle.js`).

## Try it

```bash
jobrun demo
```

starts five short example jobs (about 2 minutes) in one group, on any Linux machine with Python, no Slurm needed:

- a training run with stages and a tqdm bar, using half a CPU and 128 MB of RAM against its budget, so it shows in
  the **Resources** panel;
- a sweep whose progress counts `Trial N completed` lines, and that reports a problem halfway (`JOBRUN_EVENT warn`);
- a report that waits for the training run;
- a pool: two workers that work through one list of 24 cases together.

Watch them in the **Jobs** and **Resources** panels (activity bar) or with `jobrun ls` and `jobrun res`, then remove
them with the trash icon or `jobrun rm --group "jobrun demo"`. The empty Jobs panel also has a **Run Demo Jobs**
button.

## Uninstall

```bash
jobrun uninstall            # asks before removing; --yes for no questions
```

removes exactly what `jobrun setup` installed: the command, the PATH line, the extension, the skills and the
instruction lines (the rest of those files stays as it was). Files you changed since are kept unless you pass
`--force`. The job registry `~/.jobs` (your jobs and the logs jobrun wrote) is kept unless you agree or pass
`--purge`. Running jobs keep running and finish normally. If you installed with pipx or uv, also run
`pipx uninstall jobboard` (or `uv tool uninstall jobboard`). Installed another way: remove the extension in VS Code,
the Claude Code plugin with `/plugin uninstall jobrun`, and skills from `npx skills` with `npx skills remove jobrun -g`.

## Quick start

```bash
jobrun run --name "eval baseline" -- python eval.py --split test   # starts detached, prints id + log path
jobrun ls                                                          # or look at the sidebar
jobrun log "eval baseline" -f                                      # ids match by exact name or id substring
jobrun stop "eval baseline"
```

```
ID           STATUS   NAME            PROGRESS      RATE    ETA    LAST STEP            ELAPSED  WHERE
261102-a28f  running  eval baseline    41% 246/600  1.6/s   14:34  0m01s ago (avg 0m00s)  2m31s    ws01
```

## Progress

Detected automatically from the newest matching log line:

| Log line | Example |
|---|---|
| tqdm bar | `246/600 [02:31<03:40, 1.6it/s]` |
| bracketed counter | `[246/600] case_042 done` |
| explicit marker | `JOBRUN_PROGRESS 246/600` |

Otherwise, say what to look for:

```bash
--count-regex 'Trial \d+ completed' --total 100        # progress = number of matching lines
--progress-regex 'case (?P<done>\d+) of (?P<total>\d+)'
```

The rate covers the last 15 completed steps of the current stage, measured up to now (so a stall lowers it), and the
ETA is the remaining work divided by that rate. A window of recent steps follows runs whose steps get slower, e.g.
parallel workers that finish their short items first; on real tuning and rollout runs it predicted the finish more
accurately than the run average or a time window.

**Is it hanging?** Each running job also shows the time since its last step next to the average step time
(`last step 1h05m ago (avg 14m10s)`; `LAST STEP` in `jobrun ls`). Once that silence is longer than all of 4 average
steps, twice the longest gap between its recent steps, and 5 minutes, the job is flagged as stalled: `⚠` and an
orange icon in the sidebar, `!` in `jobrun ls`, `"stalled": true` in `ls --json`, and `jobrun wait --any` returns.
The average and the gaps cover the same last 15 steps as the rate, up to the last step. The gap term matters for
jobs whose steps arrive in bursts, such as parallel workers that finish together: their average step is much
shorter than the usual pause between bursts. Jobs that are waiting or past their total ("finishing") are never
flagged. A running job with no step to time yet (none, or only one, in the current stage) is flagged when its log
is still missing or empty 15 minutes after its start (`no_output_s`), e.g. a Slurm job that hangs before its script
starts and never creates its output file. A log that has output but stopped growing is not enough: quiet workers
whose progress another job reports look the same. For loops with millions of steps, report by time, not per step,
so the log stays small:

```python
if time.monotonic() - last >= 10:
    print(f"JOBRUN_PROGRESS {done}/{total}", flush=True); last = time.monotonic()
```

## Groups

```bash
for v in small base large; do
  jobrun run --group "sweep 2026-11-02" --name "$v" --count-regex 'Trial \d+ completed' --total 100 \
    -- python tune.py --variant "$v"
done
jobrun stop --group "sweep 2026-11-02"
```

The sidebar shows one row per group: jobs finished, progress summed over all jobs, combined rate, and the ETA of
the slowest job. You get one notification when the group finishes, plus one for each job that fails.

## Pools

A pool is one job that several workers work through together: processes on this machine, Slurm jobs on other
nodes, started at once or added later. The list shows the pool as one row with the progress, rate and ETA of the
whole list; its workers are listed under it with their status and host, without progress bars of their own.

```bash
jobrun pool "eval queue 2026-11-24" --total 4500                          # optional: create it first
jobrun run    --pool "eval queue 2026-11-24" --name local --cpus 24 -- python worker.py queue.yml
jobrun sbatch --pool "eval queue 2026-11-24" --name node-b -- worker.sbatch queue.yml
jobrun edit ID --pool "eval queue 2026-11-24"                             # move a running job into the pool
```

`--pool NAME` joins the newest pool with that name (or id) and creates it if there is none; `jobrun pool NAME`
always creates a new one. A pool's group (`--group`) belongs to the pool, which counts as one job in it.

```
ID           STATUS   NAME                  PROGRESS          RATE      ETA        WHERE
261124-9a0c  running  eval queue            47% 2118/4500     3.19/min  Wed 00:04  2 workers on ws-1, node-b
261124-0f8c  running    └ local                                                       ws-1
261124-89f1  running    └ node-b                                                      node-b slurm:360348
```

**Progress of the list** is the newest reading any member reports: a progress bar, a counter or a
`JOBRUN_PROGRESS done/total` line about the whole list (not summed: every reading is about the same list). A
member that only reports, and works on no items, joins with `--role monitor`. Let every worker that can count the
list report it, not just one: when the only reporter ends before the others, the count stands still. The pool then
shows the age of its count (`1249/1800 (as of 14:02)`) and an estimated ETA (`~16:26`) from the last known rate.

**Without a reading of the whole list**, workers can print `JOBRUN_ITEM [label]` after each finished item; the
pool's progress is then the sum of these items out of the pool's `--total`, and the label shows as the worker's last
item. `--item-regex` counts lines of programs that print no markers.

**Status:**

| Situation | Pool |
|---|---|
| a worker runs | running |
| a worker fails while others run | running, with a warning (the others take over its items) |
| a worker's log is still missing or empty 15 minutes after its start (`no_output_s`) | running, with a warning naming the worker and how to stop it |
| the member that reported the list has ended, and no running one reports it for 15 minutes | running, with a warning and how to add a monitor |
| list complete, a worker still runs 15 minutes later | running ("finishing"), with a warning naming the worker and how to stop it |
| all workers ended, list complete | done (with a warning if a worker failed) |
| all workers ended successfully, items left | done, with a warning: items may be unprocessed, or the count is stale |
| a worker failed and items are left, or every worker failed | error |
| no job joined yet | waiting; cancelled after 10 minutes; `stop` or `rm` ends it at once |

`--after POOL` waits for the whole pool, `stop POOL` stops all its workers, `stop WORKER` only that one. `wait`
treats a pool that ended with items left as unsuccessful (exit 1), and `wait --any POOL` wakes on a worker that
fails. In the sidebar, expand a pool to see its workers with their status, host and last item.

## Stages

A program announces its phases with one line each; progress, rate and ETA then apply per stage, and the
dashboard lists finished stages with their durations:

```bash
echo "JOBRUN_STAGE download 1/2"     # shell; in Python: print("JOBRUN_STAGE download 1/2", flush=True)
...
echo "JOBRUN_STAGE convert 2/2"
```

`--stages download,convert` lists planned stages before they are reached.

## Report problems

A job that keeps running although something went wrong (a failed sub-task, a skipped input, a fallback) can say so
with one line; jobrun cannot see such a failure otherwise:

```bash
echo "JOBRUN_EVENT error pipeline case15 failed: see logs/case15.log"   # Python: print("JOBRUN_EVENT error ...", flush=True)
echo "JOBRUN_EVENT warn disk almost full, skipping checkpoints"
```

The level is `error` or `warn` (also `warning`; an optional colon after it is fine), the rest of the line is the
message. The job is then marked as **degraded**: its message in the sidebar (red or yellow icon while it runs, with
the newest events in the tooltip), in `jobrun ls` (`[error: pipeline case15 failed ...]`) and in `ls --json` / `show`
(`degraded`: the most severe level so far, `events`: the newest five, `event_count`). The status itself stays as it
is, so the job still ends as done or error. Each new event is a notification (`notifyOn`: `event`) and wakes
`jobrun wait --any`.

## Dependencies

```bash
jobrun run --name "prepare n100" -- python prepare.py --n 100
jobrun run --name "tune base" --after "prepare n100" -- python tune.py base.yml
```

The second job is **waiting** (no elapsed time) until the first one succeeds, then starts; if the first one fails,
it is **cancelled**. The dashboard lists it right after the job it waits for, on the same level. `--after` takes ids or names, repeatable or
comma-separated. With `jobrun sbatch --after <slurm job>`, Slurm's own `--dependency=afterok` is used.

## Status

| Status | Icon | Meaning |
|---|---|---|
| waiting | 🕒 | not started: waits for `--after` jobs or in the Slurm queue |
| starting / running | ⟳ | |
| done | ✓ | exit code 0 |
| error | ✗ | non-zero exit, killed by a signal, time limit, out of memory (the reason is shown) |
| stopped | ■ | stopped by `jobrun stop` / `scancel` while running |
| stopping | ■ | a Slurm job that ended (usually stopped), but whose node still releases it (`squeue`: COMPLETING); becomes its final status once it has left the queue |
| cancelled | ⊘ | never started: a dependency failed, or stopped while waiting |
| lost | ⚠ | the supervisor vanished without recording an exit (e.g. reboot) |
| ended | ○ | a tracked process ended, a Slurm job left the queue while `sacct` fails, or the job was moved to finished by hand; its exit code is unknown |
| unknown | ? | Slurm answers neither `sacct` nor `squeue`, and the job was never seen before |

## Changing a running job

```bash
jobrun edit ID --name "case15 pipeline" --group "sweep" --after "case15 tuning"     # also --after '' to clear
jobrun edit ID --stages tune,rollout --stage-at 'rollout=JOBRUN_PROGRESS' --count-regex 'Trial \d+ completed' --total 100
```

Only the registration changes; the command keeps running. `--stage-at NAME=REGEX` starts stage NAME at the first log
line matching REGEX, for programs that print no stage markers. A job that waits for its dependency by itself (e.g. a
script that polls) also shows as waiting once it has `--after`, and its runtime counts from the dependency's end.

## Slurm

```bash
jobrun sbatch --name "train fold0" -- --time=04:00:00 train.sbatch     # submit and track
jobrun track --slurm 324562                                            # track an existing job
jobrun sbatch --log 'logs/%x-%j.err' -- train.sbatch                   # read progress from stderr
```

States come from `sacct`, so this also works where `scontrol` is disabled. Results are cached for 30 s, so open
dashboards don't keep querying Slurm. Stop uses `scancel`.

A job still in the queue shows when the scheduler expects to start it, on which node, and why it waits:
`waiting for Slurm queue · start ~Fri 15:15 on node2 (Priority)`. The estimate is Slurm's backfill estimate (from
`squeue`; `sacct` has none), and it moves as other jobs end early or higher-priority jobs arrive. Jobs waiting for a
dependency usually have no estimate.

Your Slurm jobs that were started without jobrun (plain `sbatch`, `srun`, `salloc`) are listed too, under **Untracked
Slurm jobs** at the bottom of the Jobs panel, with their state, node and times from `squeue`. Without their log the
board has no progress, stall check or notification for them: **Track** (the + button) adopts one, as
`jobrun track --slurm ID` does; **Hide** leaves one out. `jobrun ls` names them in its last line, and `jobrun untracked`
lists them (`--hide ID`, `--unhide ID`). Jobs removed from the board with `rm` stay off this list. Plain processes are
not listed: a machine runs too many to tell which are yours to watch.

## Wait for jobs

```bash
jobrun wait ID ID2        # or --group G: until all have ended; exits 0 only if everything finished successfully
jobrun wait --any ID ID2  # or --group G: until the first of them ends, reports a problem, or stalls
```

`--any` returns as soon as one of the jobs **ends** (also when one has ended already), reports a new
**`JOBRUN_EVENT`** ([Report problems](#report-problems)) or starts to **stall**. It prints one line per trigger, then
the jobs that are still active, and exits 0 only if every trigger is a job that finished successfully (`done`):

```
261123-c35f  error     tune base    33% 1/3 (exit code 3)  after 4m02s
261123-4c40  running   tune queue   JOBRUN_EVENT error: pipeline case15 failed
still active: 261123-6443 261123-4c40
```

For a pool, `--any` also returns when any single worker or monitor of the pool ends: a successful end prints its
own line (`261124-ef4d  done  slurm eris  worker of pool tune queue (261124-5ad8)  after 2h41m`), a failed one is
the pool's event (`worker slurm eris on eris ended (error: exit code 1)`). The still-active line gives the pool's
running workers, e.g. `still active: 261124-5ad8 (1 workers)`.

Events, stalls and pool members that end count from the moment `wait --any` starts, so waiting again on the same jobs
does not return for the same event. Jobs that have ended do. When jobs are still active, the last line is the command
to wait again:

```
rearm: jobrun wait --any 261124-5ad8 --since 1795600686.518
```

`--since T` counts events, pool members that ended and removals from time T (the check that found the triggers)
instead of from the start of the new wait, so nothing that happens while you act on the first triggers is lost. An
end in the few seconds that check took may be reported a second time.

A job removed while someone waits for it is reported with the status it had when it was removed
(`removed from the registry`), also a removed pool worker. A job that runs `--after` a removed job starts if that job
had ended `done`.

Without `--any`, `wait` waits for all jobs, as before; that stays the default because scripts rely on
`jobrun wait --group G && next-step`, which must not continue after the first job. Agents that watch several jobs
should use `--any` (or one `wait` per job), so that a crash is reported at once instead of when the last job ends.
Waiting is separate from running: if the waiting shell dies, the job keeps running and stays tracked.

## Logs

- `jobrun run` writes the command's output to `~/.jobs/logs/<id>.log`, or to `--log FILE`.
- `jobrun sbatch` writes the Slurm log there too, unless you or the script set `--output`.
- Removing a job (`rm`, `clean`, or the trash icon) also deletes the logs jobrun **wrote**. Logs it only
  **read**, such as your experiment's own log files, are never deleted.
- Every removal is recorded in `~/.jobs/removed.log`, one JSON line per job: its status and end time (so `wait` and
  `--after` still know how it ended), the jobrun command and the process that called it (a shell, an agent, or the
  VS Code extension), so a job missing from the list can be traced. Removing a finished worker of a pool that still
  runs also drops its items and its success from the pool's row.
- Logs jobrun writes are capped at 512 MB (setting `max_log_mb`, or `--max-log-mb` per job). Beyond that, jobrun cuts
  the **middle** of the log: it keeps the first 16 MB (`log_keep_head_mb`: configuration, early warnings) and the
  newest 256 MB, with a line saying what was dropped in between. The job is not affected: it keeps writing to the
  same file, and progress counting sees every line before it is cut. The Job Board shows how much was cut.
- Logs of Slurm jobs and adopted processes are written by the job itself, so jobrun cannot cap them; the Job Board
  marks them when they grow past `max_log_mb`.

## Settings

The **VS Code settings** (in the Settings editor, search for `@ext:kreitner.jobboard`) cover the dashboard:

| Setting | Default | |
|---|---|---|
| `jobboard.finishedDays` | 30 | Show finished jobs of the last N days (nothing is deleted) |
| `jobboard.notifyOn` | done, error, stalled, event | Notifications for: `done`, `error`, `stopped`, `cancelled`, `stalled`, `event` (a `JOBRUN_EVENT` line), `logTrimmed` |
| `jobboard.etaFormat` | clock | `clock` (ETA 16:40), `remaining` (ETA in 2h10m) or `both` |
| `jobboard.rowDetails` | all | Which of `rate`, `eta`, `lastStep`, `elapsed` a running job's row shows |
| `jobboard.progressRow` | on | An expanded running job, pool or group shows its progress on its own row under the name; collapsed rows keep one line |
| `jobboard.groupBy` | status | `status` (Running / Finished), `host` (one section per machine or Slurm node) or `none` |
| `jobboard.statusBar` | running | Count `running` or `active` (also waiting) jobs, or `hidden` |
| `jobboard.diskWarnGB` | 5 | Warn when the disk with the registry or a running job's log has less free space |
| `jobboard.refreshSeconds` · `jobboard.resourceSeconds` | 10 · 15 | Seconds from the end of one refresh of the job list or the Resources view to the start of the next (also with the clock button in each view's title bar). Refreshes never overlap; 0 runs them one after the other |
| `jobboard.resourcesNodeDetails` | resources | Expanding a node in the Resources view shows `resources` (CPU, RAM, GPU rows with the jobs below) or `jobs` (the jobs directly; the node's row shows the resources) |
| `jobboard.resourcesGroupBy` | sharedPartitions | How the Resources view groups nodes: `sharedPartitions`, `partitions`, `gpuType` or `none` |
| `jobboard.resourcesIcon` | worst | What a node's light shows: `worst`, `best`, `gpu`, `cpu` or `ram` |
| `jobboard.lightColors` · `jobboard.lightCustomColors` | trafficLight · {} | Light colors: `trafficLight` (pastel), `colorBlind` (blue, amber, rose), `vivid` or `custom` with your own `{"free", "light", "busy"}` colors. The shape tells the state without color: ○ free, ◒ partly taken, ● full |
| `jobboard.resourcesTextLights` | colored | Lights inside text (a node's row in `jobs` mode, tooltips): `colored` emoji, `shapes` (○ ◒ ●) or `none` |
| `jobboard.resourcesShowNoAccess` · `jobboard.clusterPartitionAccess` | on · {} | Show nodes you cannot use (with a lock) when all nodes are shown; per-partition corrections, e.g. `{"gpu": true}` |
| `jobboard.clusterAssumeAccountPartitions` | on | Where nothing better is known, a partition named after a Slurm account admits only that account |
| `jobboard.updateWhileUnfocused` | on | Keep the views up to date while VS Code is not focused (e.g. on a second monitor); off: redraw when the window regains focus |
| `jobboard.command` · `jobboard.registry` | | Path to `jobrun`; registry folder (`JOBRUN_HOME`) |

Settings that jobrun itself uses live in the registry's `config.json`, so they hold on every machine that shares
the registry, also for jobs started outside VS Code. The VS Code settings `stallFactor`, `stallGapFactor`,
`stallMinSeconds`, `maxLogMB`, `logKeepHeadMB` and `autoCleanDays` write it; `jobrun config` shows and changes it from the terminal:

```bash
jobrun config                        # all settings, with their source (default, config, env)
jobrun config auto_clean_days=90     # set; `--unset KEY` goes back to the default
```

| Key | Default | |
|---|---|---|
| `stall_factor` · `stall_gap_factor` · `stall_min_s` | 4 · 2 · 300 | A running job is **stalled** (⚠) after this many average step times without progress, this many times the longest recent gap between steps (0: ignore gaps), and at least this many seconds |
| `no_output_s` | 900 | A running job without step times is **stalled** when its log is still missing or empty this many seconds after its start; a pool warns about a worker still running this long after its list is complete (0: never) |
| `max_log_mb` · `log_keep_head_mb` | 512 · 16 | Log cap, and the start of the log that is always kept (see [Logs](#logs)) |
| `auto_clean_days` | 0 (never) | **Delete** finished jobs that ended more than N days ago, with the logs jobrun wrote; checked at most once an hour |

An environment variable `JOBRUN_<KEY>` (e.g. `JOBRUN_AUTO_CLEAN_DAYS=0`) takes precedence over the file.

## Use with AI coding agents

`jobrun setup` installs the [jobrun skill](https://github.com/KreitnerL/jobboard/blob/main/skills/jobrun/SKILL.md) for the agents you pick (see
[Install](#install--update); also available as a Claude Code plugin and through `npx skills add`). The agent then launches every long command through `jobrun`, names and groups its jobs, picks
a sensible progress unit, declares the job's CPU budget, checks `jobrun res` before big jobs, and looks at
`jobrun ls` instead of asking you. For another agent, use `npx skills add KreitnerL/jobboard -g -a <agent>` or copy
`skills/jobrun` into its skills folder, and add the instruction line above to its instructions file.

## Commands

| Command | |
|---|---|
| `run [--fg] -- CMD` | Run under supervision: detached by default; `--fg` stays in the foreground and also prints the output |
| `pool NAME` | Create a [pool](#pools); workers join it with `--pool` on `run`, `sbatch`, `track` or `edit` |
| `sbatch -- ARGS` | Submit with `sbatch` and track |
| `track --pid PID` / `--slurm ID` | Adopt a running process or Slurm job; a process's log is detected from its stdout |
| `ls [--all] [--json]` | List jobs (finished ones from the last 3 days unless `--all`) |
| `untracked [--hide ID]` | Your Slurm jobs that are not on the board (started without jobrun) |
| `res [--json]` | CPU, RAM, GPU, VRAM per node: used and reserved, per job |
| `cluster [-j] [-p PART] [--json]` | All Slurm nodes and this machine: CPUs, RAM, GPUs allocated of total, with one GPU light and VRAM / UTL; `-j`: each GPU and the jobs on each node |
| `show ID` · `log ID [-f]` | Details as JSON · tail the log |
| `wait [--any] ID` / `--group G` | Block until all have ended; `--any`: until one ends, reports a `JOBRUN_EVENT` or stalls |
| `stop ID` / `--group G` | SIGTERM to the whole process tree, then SIGKILL after 10 s; `scancel` for Slurm |
| `close ID` / `--group G` `[--undo]` | Show an active job as ended without touching it, for entries stuck on the board; `--undo` takes it back |
| `edit ID [options]` | Change name, group, `--after`, stages or progress settings, also while running |
| `rm ID` · `clean [--days 7]` | Remove from the list (with the logs jobrun wrote) |
| `config [KEY[=VALUE]]` | Show or change the [settings](#settings) |
| `demo` | Start three short example jobs |
| `setup` · `uninstall` | Install or remove the command, the VS Code extension and the agent skill |

Common options: `--name`, `--group`, `--pool`, `--role`, `--after`, `--stages`, `--stage-at`, `--log`, `--count-regex`,
`--progress-regex`, `--item-regex`, `--total`, and the budget `--cpus`, `--mem`, `--gpus`.

## Log markers

Lines a program can print (anywhere in a line; one per line) to tell jobrun what it is doing:

| Marker | |
|---|---|
| `JOBRUN_PROGRESS 246/600` | progress of the current stage ([Progress](#progress)) |
| `JOBRUN_STAGE convert 2/3` | a new stage begins; `2/3` is optional ([Stages](#stages)) |
| `JOBRUN_BUDGET cpus=12 mem=96G gpus=1` | what the job has been given, any subset of the keys (shown as reserved in the Resources view) |
| `JOBRUN_EVENT error <message>` · `JOBRUN_EVENT warn <message>` | a problem while the job keeps running ([Report problems](#report-problems)) |
| `JOBRUN_ITEM [label]` | a pool's worker finished one item of the shared list ([Pools](#pools)) |

## How it works

Each job is a few small files in `~/.jobs` (`$JOBRUN_HOME`). Point it at a shared filesystem and jobs on cluster
nodes show up too.

- A small **supervisor** process starts the command, writes its output to the log, writes a heartbeat file every
  30 s and records the exit code. It uses about 13 MB of memory and practically no CPU.
- The supervisor also reads the log's new lines every 2 s for stages and progress, so stage times are right even
  when no dashboard is open. For tracked and Slurm jobs, the readers do this.
- **Readers** (`jobrun ls`, the sidebar every 10 s) work out status and progress: from the pid or heartbeat, from
  `sacct`, and from the log. Finished jobs are cached. One refresh with 300 finished jobs takes about 0.25 s.
- While `sacct` fails (e.g. the accounting database is down), `squeue` answers instead. `sacct` is tried first at every
  refresh, so it takes over again within 30 s of coming back. A job that `squeue` no longer lists shows as **ended**
  until then, and jobs that wait for it (`--after`) keep waiting until its outcome is known.
- A job whose supervisor disappears without recording an exit (e.g. after a reboot) shows as **lost** instead of
  running forever.

Requires Linux (`/proc`) and Python ≥ 3.9. Slurm is optional.

`jobrun setup` records everything it creates in `~/.local/share/jobboard/install.json`; `jobrun uninstall` works
through that list.

## License

MIT
