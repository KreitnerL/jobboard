// Job Board: a tree view over `jobrun ls --json`. All job logic lives in the jobrun CLI;
// this file only polls it, renders rows and forwards stop/remove/clean.
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const JSON_SCHEMA = 2;  // newest `jobrun ls --json` format this extension understands
const ACTIVE = new Set(['starting', 'waiting', 'running', 'unknown']);
// [codicon, theme color]; active states first, then outcomes
const ICONS = {
  waiting: ['clock', 'charts.yellow'],              // dependency or Slurm queue: not started yet
  starting: ['loading~spin', undefined],
  running: ['sync~spin', 'charts.blue'],
  unknown: ['question', 'charts.yellow'],
  done: ['pass-filled', 'testing.iconPassed'],
  error: ['error', 'testing.iconFailed'],           // non-zero exit, signal, time limit, out of memory
  stopped: ['debug-stop', 'charts.orange'],         // stopped while running
  stopping: ['debug-stop', 'charts.yellow'],        // ended, but Slurm still releases it (COMPLETING)
  cancelled: ['circle-slash', 'disabledForeground'],  // never started
  lost: ['warning', 'charts.orange'],               // supervisor vanished, outcome unknown
  ended: ['circle-large-outline', undefined],       // tracked process ended, exit code unknown
};
const DEGRADED_COLORS = { error: 'charts.red', warn: 'charts.yellow' };  // a running job that reported JOBRUN_EVENT
const LEGACY_STATUS = { failed: 'error', timeout: 'error', oom: 'error', killed: 'stopped', skipped: 'cancelled', pending: 'waiting' };

function normalize(item) {
  item.status = LEGACY_STATUS[item.status] || item.status;
  return item;
}

function config() {
  return vscode.workspace.getConfiguration('jobboard');
}

// A setting's value only when the user set it (user, remote or workspace settings), else undefined.
function explicitValue(key) {
  const inspected = config().inspect(key) || {};
  return [inspected.workspaceFolderValue, inspected.workspaceValue, inspected.globalValue].find(v => v !== undefined);
}

// Settings that jobrun itself uses, kept in the registry's config.json so they also hold for jobs started outside
// VS Code and on other machines: VS Code setting -> `jobrun config` key.
const SHARED_SETTINGS = {
  stallFactor: 'stall_factor', stallGapFactor: 'stall_gap_factor', stallMinSeconds: 'stall_min_s', noOutputSeconds: 'no_output_s',
  maxLogMB: 'max_log_mb',
  logKeepHeadMB: 'log_keep_head_mb',
  autoCleanDays: 'auto_clean_days',
};

// Write the shared settings the user has set; a setting reset in VS Code (event) goes back to jobrun's default.
// Settings never touched in VS Code are left alone, so a value set with `jobrun config` survives.
async function syncSharedSettings(event) {
  const args = [];
  for (const [key, name] of Object.entries(SHARED_SETTINGS)) {
    const value = explicitValue(key);
    if (value !== undefined) args.push(`${name}=${value}`);
    else if (event && event.affectsConfiguration(`jobboard.${key}`)) args.push('--unset', name);
  }
  if (!args.length) return;
  try {
    await jobrun(['config', ...args]);
  } catch (err) {
    vscode.window.showWarningMessage(`Job Board could not store its settings with jobrun (${err.message}); update jobrun with \`jobrun setup\`.`);
  }
}

// Events that notify (jobboard.notifyOn); the old notifyOnFinish: false, if set and notifyOn is not, means none.
function notifyEvents() {
  if (explicitValue('notifyOn') === undefined && explicitValue('notifyOnFinish') === false) return new Set();
  return new Set(config().get('notifyOn') || []);
}

let jobrunSettings = {};  // the effective jobrun settings, from `jobrun ls --json`

function logBig(job) {
  return !job.log_owned && jobrunSettings.max_log_mb > 0 && job.log_bytes > jobrunSettings.max_log_mb * 2 ** 20;
}

function logNote(job) {
  if (job.log_dropped > 0) return `${bytes(job.log_dropped)} cut from the middle (log cap ${jobrunSettings.max_log_mb || '?'} MB)`;
  if (logBig(job)) return `${bytes(job.log_bytes)}: larger than the log cap (${jobrunSettings.max_log_mb} MB), which applies only to logs jobrun writes`;
  return '';
}

let extensionPath = '';

function onPath(name) {
  return (process.env.PATH || '').split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, name)));
}

// The jobrun CLI: the setting, ~/.local/bin/jobrun (jobrun setup), jobrun on PATH (pipx), else the copy bundled
// with this extension, so the Job Board works right after installing it from a .vsix or the Marketplace.
function jobrunCommand() {
  const configured = config().get('command');
  if (configured) return [configured, []];
  const local = path.join(os.homedir(), '.local', 'bin', 'jobrun');
  if (fs.existsSync(local)) return [local, []];
  if (onPath('jobrun')) return ['jobrun', []];
  return ['python3', [path.join(extensionPath, 'bundle', 'jobrun.py')]];
}

function jobrun(args) {
  const [command, prefix] = jobrunCommand();
  const env = { ...process.env };
  if (config().get('registry')) env.JOBRUN_HOME = config().get('registry');
  return new Promise((resolve, reject) => {
    cp.execFile(command, [...prefix, ...args], { env, timeout: 60000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

function duration(seconds) {
  if (seconds == null) return '';
  const s = Math.floor(seconds);
  if (s >= 86400) return `${Math.floor(s / 86400)}d${String(Math.floor((s % 86400) / 3600)).padStart(2, '0')}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

function rate(perSecond) {
  if (!perSecond) return '';
  for (const [unit, scale] of [['s', 1], ['min', 60], ['h', 3600]]) {
    if (perSecond * scale >= 1) return `${+(perSecond * scale).toPrecision(3)}/${unit}`;
  }
  return `${+(perSecond * 86400).toPrecision(3)}/d`;
}

function clock(epoch) {
  if (!epoch) return '';
  const when = new Date(epoch * 1000);
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (when.toDateString() === new Date().toDateString()) return time;
  return `${when.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

function eta(epoch) {
  const left = `in ${duration(Math.max(0, epoch - Date.now() / 1000))}`;
  const format = config().get('etaFormat');
  return format === 'remaining' ? `ETA ${left}` : format === 'both' ? `ETA ${clock(epoch)} (${left})` : `ETA ${clock(epoch)}`;
}

function count(n) {
  if (n == null) return '';
  for (const [suffix, scale] of [['G', 1e9], ['M', 1e6], ['k', 1e3]]) {
    if (n >= (suffix === 'k' ? 10 * scale : scale)) return `${+(n / scale).toPrecision(3)}${suffix}`;
  }
  return String(n);
}

function bar(fraction, width = 10) {
  const filled = Math.round(Math.max(0, Math.min(1, fraction)) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function progressText(item) {
  if (item.done == null) return '';
  return item.total ? `${count(item.done)}/${count(item.total)}` : `${count(item.done)} done`;
}

// Time since the last step next to the average step time, so a hanging job stands out; ⚠ once it is well
// overdue (`stalled`, decided by jobrun).
// Why a stalled job may hang: no step for far longer than usual, or (no step times to compare with) no output.
function stallText(job) {
  return job.stall_note || `no step for ${duration(job.idle_s)} (average step ${duration(job.step_s)})`;
}

function lastStep(job) {
  const average = job.step_s ? ` (avg ${duration(job.step_s)})` : '';
  return `${job.stalled ? '⚠ ' : ''}last step ${duration(job.idle_s)} ago${average}`;
}

// The newest problem a job reported with a JOBRUN_EVENT line (a group: the most severe level among its jobs).
function eventText(job) {
  if (!job.degraded) return '';
  const newest = (job.events || []).slice(-1)[0];
  if (!newest) return `⚠ ${job.degraded}`;
  const more = job.event_count > 1 ? ` (+${job.event_count - 1} more)` : '';
  return `⚠ ${newest.level}: ${newest.message}${more}`;
}

// Slurm pending reasons that need a word of explanation
const REASON_HINTS = {
  PartitionConfig: "PartitionConfig: the partition does not admit this job's account or group, it will never start (try -A)",
};

// A job in the Slurm queue: when and where the scheduler expects to start it, and why it still waits.
function queueText(job) {
  const parts = [];
  if (job.expected_start && job.expected_start > Date.now() / 1000) {
    parts.push(`start ~${clock(job.expected_start)}${job.sched_nodes ? ` on ${job.sched_nodes}` : ''}`);
  }
  if (job.pending_reason) parts.push(`(${REASON_HINTS[job.pending_reason] || job.pending_reason})`);
  return parts.join(' ');
}

function waitingText(job) {
  return [`waiting for ${(job.waiting_for || []).join(', ') || 'dependencies'}`, queueText(job)].filter(Boolean).join(' · ');
}

// A pool's workers: how many run, on how many hosts, and how many failed.
// A pool's members: running workers (all while none runs), monitors, the machines the workers run on, failures.
function workersText(pool, jobs) {
  const members = jobs.filter(job => job.pool === pool.id && job.role !== 'monitor');
  const failed = members.filter(job => ['error', 'lost'].includes(job.status)).length;
  const n = pool.active_workers || members.length;
  const monitors = (pool.monitors || []).length;
  const hosts = pool.hosts || [];
  const where = hosts.length > 3 ? ` on ${hosts.length} hosts` : hosts.length ? ` on ${hosts.join(', ')}` : '';
  const monitor = monitors === 1 ? ' + monitor' : monitors ? ` + ${monitors} monitors` : '';
  return `${n} worker${n === 1 ? '' : 's'}${monitor}${where}${failed ? ` · ${failed} failed` : ''}`;
}

// A pool's worker: where it runs and what it does; the one progress bar is on the pool's row.
function describeWorker(job) {
  const parts = [];
  if (job.degraded) parts.push(eventText(job));
  if (job.status === 'waiting') return waitingText(job);
  parts.push(job.reason ? `${job.status}: ${job.reason}` : job.status);
  if (job.role === 'monitor') parts.push('monitor');
  parts.push([job.host, job.slurm_id && `slurm ${job.slurm_id}`].filter(Boolean).join(' '));
  if (job.item_label && ACTIVE.has(job.status)) parts.push(`last: ${job.item_label}`);
  parts.push(duration(job.elapsed_s));
  return parts.filter(Boolean).join(' · ');
}

// part: 'all' (one row), 'head' (what comes before the progress) or 'tail' (the progress and what follows it)
function describe(job, jobs = [], part = 'all') {
  if (job.pool) return part === 'tail' ? '' : describeWorker(job);
  const parts = [];
  if (job.degraded) parts.push(eventText(job));
  if (job.jobs) {
    const other = Object.entries(job.counts || {}).filter(([status]) => status !== 'done' && !ACTIVE.has(status))
      .map(([status, n]) => `${n} ${status}`);
    parts.push(`${job.finished}/${job.jobs} jobs${other.length ? ` (${other.join(', ')})` : ''}`);
  }
  if (job.kind === 'pool') parts.push(workersText(job, jobs));
  if (!job.jobs && job.status === 'waiting') return part === 'tail' ? '' : waitingText(job);
  if (!job.jobs && job.status === 'cancelled') return part === 'tail' ? '' : `cancelled: ${job.reason || 'never started'}`;
  if (job.stage) parts.push(`${job.stage_no}/${job.stage_of || '?'} ${job.stage}`);
  let cut = null;
  if (ACTIVE.has(job.status)) {
    cut = parts.length;
    const show = new Set(config().get('rowDetails') || ['rate', 'eta', 'lastStep', 'elapsed']);
    if (job.fraction != null) parts.push(`${bar(job.fraction)} ${Math.round(job.fraction * 100)}%`, `${count(job.done)}/${count(job.total)}${job.count_at ? ` (as of ${clock(job.count_at)})` : ''}`);
    else if (job.done != null) parts.push(`${count(job.done)} done`);
    else parts.push(job.status);
    if (job.rate_per_s && !job.finishing && show.has('rate')) parts.push(rate(job.rate_per_s));
    if (job.finishing) parts.push('finishing');
    else if (job.eta && show.has('eta')) parts.push(`${eta(job.eta)}${job.eta_estimated ? ' (estimate)' : ''}`);
    if (job.idle_s != null && (show.has('lastStep') || job.stalled)) parts.push(lastStep(job));
    else if (job.stalled && job.stall_note) parts.push(`⚠ ${job.stall_note}`);
    if (show.has('elapsed')) parts.push(duration(job.elapsed_s));
  } else {
    parts.push(job.reason ? `${job.status}: ${job.reason}` : job.status);
    if (job.done != null) parts.push(progressText(job));
    parts.push(duration(job.elapsed_s));
    if (job.ended) parts.push(`ended ${clock(job.ended)}`);
  }
  if (part === 'head') return parts.slice(0, cut ?? parts.length).join(' · ');
  if (part === 'tail') return cut == null ? '' : parts.slice(cut).join(' · ');
  return parts.join(' · ');
}

// Rows the user has expanded. With jobboard.progressRow, an expanded running job or group shows its progress on a
// row of its own under the name (progressItem), so a narrow sidebar still shows it; collapsed rows keep one line.
const expandedRows = new Set();

function progressSplit(entry, jobs) {
  return config().get('progressRow') !== false && expandedRows.has(entry.id) && !entry.pool
    && ACTIVE.has(entry.status) && describe(entry, jobs, 'tail') !== '';
}

function progressItem(entry, jobs) {
  const item = new vscode.TreeItem('');
  item.id = `${entry.id}-progress`;
  item.description = describe(entry, jobs, 'tail');  // grey, as on the collapsed row
  item.tooltip = describe(entry, jobs);
  item.iconPath = new vscode.ThemeIcon('pulse');
  return item;
}

// The details of a job or pool, [key, value] (empty values included): its tooltip and Copy Details.
function detailRows(job) {
  const where = job.kind === 'pool' ? (job.hosts || []).join(', ')
    : [job.host, job.slurm_id && `slurm ${job.slurm_id}`, job.pid && `pid ${job.pid}`].filter(Boolean).join(', ');
  return [
    ['id', job.id], ['where', where], ['started', job.started && new Date(job.started * 1000).toLocaleString()],
    ['ended', job.ended && new Date(job.ended * 1000).toLocaleString()], ['elapsed', duration(job.elapsed_s)],
    ['progress', job.done != null ? `${job.done}${job.total ? ` / ${job.total}` : ''}` : ''],
    ['rate', rate(job.rate_per_s)], ['ETA', job.eta && `${new Date(job.eta * 1000).toLocaleString()}${job.eta_estimated ? ' (estimate from the last known rate)' : ''}`],
    ['last progress', job.progress_at && `${new Date(job.progress_at * 1000).toLocaleString()} (${duration(Date.now() / 1000 - job.progress_at)} ago)`],
    ['average step', job.step_s && duration(job.step_s)],
    ['cwd', job.cwd], ['log', job.log], ['log size', logNote(job)],
    ['after', (job.after_names || []).join(', ')], ['waiting for', (job.waiting_for || []).join(', ')], ['reason', job.reason],
    ['expected start', job.expected_start && `${new Date(job.expected_start * 1000).toLocaleString()} (Slurm's estimate; it moves as other jobs end or arrive)`],
    ['planned nodes', job.sched_nodes], ['why queued', job.pending_reason],
    ['workers', job.kind === 'pool' && `${job.active_workers} running of ${(job.workers || []).length}${(job.monitors || []).length ? `, ${job.monitors.length} monitor` : ''}`],
    ['last item', job.item_label],
  ];
}

// A job's or pool's details as plain text, for the clipboard: what its tooltip shows.
function detailsText(job, jobs = []) {
  const lines = [`${job.name} — ${job.status}`, ...detailRows(job).filter(([, value]) => value).map(([key, value]) => `${key}: ${value}`)];
  if (job.kind === 'pool') {
    for (const member of jobs.filter(other => other.pool === job.id)) {
      const where = [member.host, member.slurm_id && `slurm ${member.slurm_id}`, member.pid && `pid ${member.pid}`].filter(Boolean).join(' ');
      const state = member.reason ? `${member.status}: ${member.reason}` : member.status;
      lines.push(`${member.role === 'monitor' ? 'monitor' : 'worker'} ${member.name}: ` +
        [member.id, state, where, duration(member.elapsed_s), member.item_label && `last item ${member.item_label}`].filter(Boolean).join(' · '));
    }
  }
  if ((job.events || []).length) {
    lines.push(`reported problems (${job.event_count} in total${job.event_count > job.events.length ? `, newest ${job.events.length}` : ''}):`);
    for (const event of job.events) lines.push(`  ${event.level}${event.at ? ` at ${new Date(event.at * 1000).toLocaleTimeString()}` : ''}: ${event.message}`);
  }
  if (job.cmd) lines.push(`cmd: ${job.cmd}`);
  if (job.last_line) lines.push(`last line: ${job.last_line}`);
  return lines.join('\n') + '\n';
}

function tooltip(job) {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`$(${(ICONS[job.status] || ['circle-outline'])[0].split('~')[0]}) **${job.name}** — ${job.status}\n\n`);
  md.supportThemeIcons = true;
  for (const [key, value] of detailRows(job)) if (value) md.appendMarkdown(`${key}: \`${value}\`  \n`);
  if (job.stalled) md.appendMarkdown(job.stall_note ? `\n*The job may hang: ${job.stall_note}.*\n\n`
    : `\n*No step for ${duration(job.idle_s)}, far longer than the average step (${duration(job.step_s)}) and the usual pauses between steps: the job may hang.*\n\n`);
  if ((job.events || []).length) {
    md.appendMarkdown(`\n**Reported problems** (JOBRUN_EVENT, ${job.event_count} in total${job.event_count > job.events.length ? `, newest ${job.events.length}` : ''}):\n\n`);
    for (const event of job.events) {
      md.appendMarkdown(`- ${event.level}${event.at ? ` at ${new Date(event.at * 1000).toLocaleTimeString()}` : ''}: `);
      md.appendText(event.message);
      md.appendMarkdown('\n');
    }
    md.appendMarkdown('\n');
  }
  if (job.incomplete) md.appendMarkdown(`\n*All workers ended, but the list is at ${job.done}/${job.total}. Check whether items were left unprocessed, or whether the count is stale.*\n\n`);
  if (job.pool) md.appendMarkdown('\n*Worker of a pool: the progress, rate and ETA of the whole list are on the pool\'s row.*\n\n');
  if (job.finishing) md.appendMarkdown('\n*At or past its total but still running: a final phase the progress pattern does not count, or a too small total.*\n\n');
  if (job.cmd) md.appendCodeblock(job.cmd, 'shell');
  if (job.last_line) md.appendCodeblock(job.last_line, 'text');
  return md;
}

// A view's tree events, never more than one that VS Code has not fetched yet. VS Code runs the view's progress bar
// for every event; in a minimized window those animations wait and would replay as a burst when it is restored. A
// change while an event is outstanding needs no event of its own: VS Code reads the current rows when it fetches.
// After TREE_EVENT_TIMEOUT_MS without a fetch an event is sent anyway; forced events (the user's own actions) always.
const TREE_EVENT_TIMEOUT_MS = 5 * 60 * 1000;

class TreeEvents {
  constructor(emitter) {
    this.emitter = emitter;
    this.since = 0;  // when the outstanding event was sent; 0: none
  }

  fire(force = false) {
    if (this.since && !force && Date.now() - this.since < TREE_EVENT_TIMEOUT_MS) return;
    this.since = Date.now();
    this.emitter.fire();
  }

  fetched() {
    this.since = 0;
  }
}

// ---------------------------------------------------------------- stable rows
// VS Code closes a row's tooltip when it redraws that row or a row above it, so a full redraw at every refresh closes
// any tooltip the user is reading. VS Code asks for a row's tooltip when the mouse rests on it (resolveTreeItem, which
// is why rows reach VS Code without one): for HOVER_HOLD_MS from then, a refresh redraws every row except that one and
// the rows above it; a refresh in that time redraws the whole view when it ends. A row added, removed or moved next to
// a held row needs a redraw of the row above it, so then the whole view is redrawn at once and the tooltip closes.
// Without a hold every refresh redraws the whole view.
// To redraw single rows, VS Code needs the same objects it was given, so rows with the same place keep their object.
const HOVER_HOLD_MS = 30 * 1000;
const KEY_SEP = '\u0001';  // a row's key: the ids of the rows above it and its own, each after KEY_SEP; '' is the top

// Give a kept row the fields of its new version, including the data it refers to (job, node, ...).
function assignRow(row, fresh) {
  for (const key of Object.keys(row)) if (!(key in fresh)) delete row[key];
  Object.assign(row, fresh);
}

class StableRows {
  // build(element, fromUpdate): the new rows below element (undefined: the top rows); emitter: the view's tree events;
  // redrawAll(): a full redraw of the view
  constructor(build, emitter, redrawAll) {
    Object.assign(this, { build, emitter, redrawAll, rows: new Map(), keys: new WeakMap(), below: new Map(), held: new Map(), timer: null });
  }

  // getChildren: the new rows, as the objects VS Code already has where their place matches
  children(element) {
    const parent = element ? this.keys.get(element) : '';
    if (parent === undefined) return this.build(element, false);  // a row this cache does not know
    const out = this.build(element, false).map(fresh => {
      if (!fresh.id) return fresh;
      const key = `${parent}${KEY_SEP}${fresh.id}`;
      const row = this.rows.get(key);
      if (!row) {
        this.rows.set(key, fresh);
        this.keys.set(fresh, key);
        return fresh;
      }
      if (row !== fresh) assignRow(row, fresh);
      return row;
    });
    this.below.set(parent, out.map(row => this.keys.get(row)).filter(Boolean));
    return out;
  }

  // getTreeItem: the row without its tooltip, so that VS Code asks for it on hover (resolveTreeItem)
  treeItem(element) {
    if (!element.tooltip) return element;
    const item = Object.assign(Object.create(Object.getPrototypeOf(element)), element);
    delete item.tooltip;
    return item;
  }

  // resolveTreeItem: the mouse rests on this row
  hover(item, element) {
    const key = this.keys.get(element);
    if (key) this.held.set(key, Date.now() + HOVER_HOLD_MS);
    item.tooltip = element.tooltip;
    return item;
  }

  // the rows held now (expired holds are dropped)
  holding() {
    const now = Date.now();
    for (const [key, until] of this.held) if (until <= now) this.held.delete(key);
    return [...this.held.keys()];
  }

  // A refresh: the whole view, or while a row is held every row but it and the rows above it. When the rows next to
  // a held row change (one is added, removed or reordered), the view is redrawn whole: a row that moved out of the
  // held part would otherwise show twice. A held row that missed an update is redrawn when its hold ends.
  update() {
    clearTimeout(this.timer);
    const held = this.holding();
    if (!held.length || !this.below.has('')) return this.redrawAll();
    const kept = new Set(['']);  // the held rows and the rows above them
    for (const key of held) {
      for (let at = key.indexOf(KEY_SEP, 1); at !== -1; at = key.indexOf(KEY_SEP, at + 1)) kept.add(key.slice(0, at));
      kept.add(key);
    }
    const rows = [];
    for (const parent of kept) {
      const old = this.below.get(parent);
      const element = parent ? this.rows.get(parent) : undefined;
      if (!old || (parent && !element)) continue;  // VS Code has not fetched the rows below it
      const fresh = this.build(element, true);
      const keys = fresh.map(item => item.id ? `${parent}${KEY_SEP}${item.id}` : null);
      if (keys.length !== old.length || keys.some((key, i) => !key || key !== old[i] || !this.rows.has(key))) {
        this.held.clear();
        return this.redrawAll();
      }
      fresh.forEach((item, i) => {
        if (kept.has(keys[i])) return;
        const row = this.rows.get(keys[i]);
        assignRow(row, item);
        rows.push(row);
      });
    }
    if (rows.length) this.emitter.fire(rows);
    const next = Math.min(...this.held.values()) - Date.now();
    this.timer = setTimeout(() => this.update(), Math.max(0, next) + 50);
  }
}

// Redraw a view whose data changed: through StableRows while a row is held, else one full redraw (TreeEvents), so
// that a minimized window collects no burst of updates.
function redrawView(provider, force = false) {
  if (provider.stable.holding().length && !provider.events.since) provider.stable.update();
  else provider.events.fire(force);
}

// ---------------------------------------------------------------- polling
// A view refreshes N seconds (its interval setting) after its previous refresh ended. Refreshes therefore never
// overlap or pile up, however short N is or however long a refresh takes: 0 means one after the other.
// A tick that refreshed nothing (the view is hidden, or a refresh the user asked for is still running) checks again
// after IDLE_RECHECK_S, so an interval of 0 does not spin while there is nothing to do.
const IDLE_RECHECK_S = 1;

function secondsText(s) {
  if (s < 60) return `${+s.toFixed(1)} s`;
  return s < 3600 ? `${+(s / 60).toFixed(1)} min` : duration(s);
}

class Poller {
  // provider: refresh() resolving to whether it refreshed, busy; key: the interval setting
  constructor(provider, key) {
    Object.assign(this, { provider, key, timer: null, stopped: false });
  }

  interval() {
    const value = Number(config().get(this.key));
    return Number.isFinite(value) ? Math.max(0, value) : (config().inspect(this.key) || {}).defaultValue;
  }

  start(seconds = this.interval()) {
    clearTimeout(this.timer);
    if (!this.stopped) this.timer = setTimeout(() => this.tick(), seconds * 1000);
  }

  async tick() {
    let refreshed = false;
    try {
      if (!this.provider.busy) refreshed = await this.provider.refresh();
    } finally {
      this.start(refreshed ? this.interval() : Math.max(IDLE_RECHECK_S, this.interval()));
    }
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.timer);
  }
}

// The clock button: common intervals, or one of your own.
async function pickInterval(poller, title, choices) {
  const current = poller.interval();
  const inspected = config().inspect(poller.key) || {};
  const values = [...new Set([...choices, current])].sort((a, b) => a - b);
  const items = values.map(s => ({
    label: `${secondsText(s)}`, value: s,
    description: [s === current ? '(current)' : '', s === inspected.defaultValue ? 'default' : ''].filter(Boolean).join(' '),
  }));
  items.push({ label: 'Custom…', custom: true });
  const picked = await vscode.window.showQuickPick(items, { title, placeHolder: 'Pause after each refresh before the next one starts' });
  if (!picked) return;
  let value = picked.value;
  if (picked.custom) {
    const text = await vscode.window.showInputBox({
      title, prompt: 'Seconds from the end of one refresh to the start of the next', value: String(current),
      validateInput: input => input.trim() !== '' && Number(input) >= 0 ? null : 'A number of seconds, 0 or more',
    });
    if (text == null) return;
    value = Number(text);
  }
  // where the setting is set: a workspace value would hide a user value
  const target = inspected.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
  await config().update(poller.key, value, target);
}

// ---------------------------------------------------------------- jobs view
// Finished jobs of a running group, and finished workers of a running pool, stay in its row under Running until the
// whole group or pool ends. "Move to Finished" puts them in a row of their own under Finished (the finished part);
// both are one row again once the group or pool has ended. Which jobs were moved is kept per job id in this window
// (it takes effect at once) and in VS Code's global state, which all windows share. The key is new to this format:
// windows that still run an earlier version keep theirs and cannot undo moves made here.
const MOVED_KEY = 'movedJobs';

// What can be moved now (JobsProvider.updateMovable): job ids, and the rows that hold them (`group:NAME`, `pool:ID`).
const movableNow = { jobs: new Set(), owners: new Set() };

// The finished part of a running group or pool: its moved jobs, with the most severe outcome among them, as jobrun's
// group_rows decides a finished group's status. key: `group:NAME` or `pool:ID`; of: how many jobs it has in all.
function finishedPart(owner, key, members, prefix, of) {
  const counts = {};
  for (const job of members) counts[job.status] = (counts[job.status] || 0) + 1;
  const status = ['error', 'lost', 'stopped', 'stopping', 'cancelled', 'ended'].find(s => counts[s]) || 'done';
  const started = Math.min(...members.map(job => job.started || Infinity));
  return { name: owner.name, key, part: 'finished', status, members, prefix, counts, of, started,
    ended: Math.max(...members.map(job => job.ended || job.started || 0)) };
}

class JobsProvider {
  constructor(state) {
    this.state = state;  // VS Code's global state: the moved jobs of all windows
    this.moved = new Set(state.get(MOVED_KEY) || []);  // and of this window, also before the state has saved them
    this.emitter = new vscode.EventEmitter();
    this.events = new TreeEvents(this.emitter);
    this.stable = new StableRows((element, fromUpdate) => this.build(element, fromUpdate), this.emitter, () => this.events.fire(true));
    this.onDidChangeTreeData = this.emitter.event;
    this.jobs = [];
    this.groups = [];
    this.error = null;
    this.loaded = false;
    this.busy = false;
    this.stale = false;
    this.view = null;
    this.previous = new Map();
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusBar.command = 'jobboard.jobs.focus';
  }

  // Redraw only while the view is visible, and (with jobboard.updateWhileUnfocused off) the window focused: the
  // changed rows only (StableRows), or at most one full redraw outstanding (TreeEvents).
  render(force = false) {
    const seen = this.view && this.view.visible && (vscode.window.state.focused || config().get('updateWhileUnfocused'));
    if (seen || force) {
      this.stale = false;
      redrawView(this, force);
    } else {
      this.stale = true;
    }
  }

  // A refresh asked for while one is running (e.g. right after `jobrun clean`) runs again when that one ends;
  // dropping it would show the pre-clean list until the next interval.
  async refresh(force = false) {
    if (this.busy) {
      this.again = this.again || { force: false };
      this.again.force = this.again.force || force;
      return false;
    }
    this.busy = true;
    try {
      const data = JSON.parse(await jobrun(['ls', '--json', '--days', String(config().get('finishedDays'))]));
      if (Array.isArray(data)) [this.jobs, this.groups] = [data, []];  // jobrun < 0.1
      else if ((data.schema || 1) > JSON_SCHEMA) throw new Error('jobrun is newer than this extension; update the extension');
      else [this.jobs, this.groups] = [data.jobs || [], data.groups || []];
      this.untracked = (data && data.untracked) || [];  // your Slurm jobs started without jobrun
      jobrunSettings = data.settings || {};
      this.jobs.forEach(normalize);
      this.groups.forEach(normalize);
      this.error = null;
      this.notify();
      this.pruneMoved();
    } catch (err) {
      this.error = err.message;
    } finally {
      this.busy = false;
    }
    this.loaded = true;
    await this.checkDisks();
    this.updateStatusBar();
    this.updateMovable();
    this.render(force);
    if (this.again) {
      const again = this.again;
      this.again = null;
      await this.refresh(again.force);
    }
    return true;
  }

  movedIds() {
    return new Set([...this.moved, ...(this.state.get(MOVED_KEY) || [])]);
  }

  // Names of the groups that still run.
  activeGroups() {
    return new Set(this.groups.filter(g => ACTIVE.has(g.status)).map(g => g.name));
  }

  // The row a job is listed in while its group or pool runs: `pool:ID` for a pool's worker or monitor, `group:NAME`
  // for a group's job; null if that group or pool has ended (or it has none).
  runningOwner(job) {
    const pool = job.pool && this.jobs.find(other => other.id === job.pool && other.kind === 'pool');
    if (pool) return ACTIVE.has(pool.status) ? `pool:${pool.id}` : null;
    return job.group && this.activeGroups().has(job.group) ? `group:${job.group}` : null;
  }

  // Finished jobs that can be moved: shown in a running group's or pool's row, not moved yet.
  movable() {
    const moved = this.movedIds();
    return this.jobs.filter(job => !ACTIVE.has(job.status) && !moved.has(job.id) && this.runningOwner(job));
  }

  // The rows' buttons and menus, and the title bar button, which shows only while there is something to move.
  updateMovable() {
    const jobs = this.movable();
    movableNow.jobs = new Set(jobs.map(job => job.id));
    movableNow.owners = new Set(jobs.map(job => this.runningOwner(job)));
    const any = jobs.length > 0;
    if (any !== this.anyMovable) vscode.commands.executeCommand('setContext', 'jobboard.canMoveFinished', any);
    this.anyMovable = any;
  }

  // Shown at once; the global state saves it in the background (a remote window's state lives on the local machine).
  moveToFinished(ids) {
    const moved = this.movedIds();
    const added = ids.filter(id => !moved.has(id));
    if (!added.length) return;
    for (const id of added) this.moved.add(id);
    this.updateMovable();
    this.render(true);
    vscode.window.setStatusBarMessage(`$(archive) Moved ${added.length} job${added.length === 1 ? '' : 's'} to Finished`, 4000);
    this.saveMoved();
  }

  // The jobs' own place again, e.g. after "Move Back to Running".
  unmove(ids) {
    for (const id of ids) this.moved.delete(id);
    this.saveMoved(new Set(ids));
  }

  // The global state gets this window's moves on top of what other windows saved meanwhile.
  saveMoved(drop = new Set()) {
    const ids = new Set([...(this.state.get(MOVED_KEY) || []), ...this.moved].filter(id => !drop.has(id)));
    Promise.resolve(this.state.update(MOVED_KEY, [...ids])).catch(err => console.error(`Job Board: moved jobs not saved: ${err.message}`));
  }

  // A moved job is forgotten only once it has left the list. Its group or pool ending is no reason: a pool between
  // workers can read as ended for one refresh, and forgetting then would put the moved jobs back for good. While a
  // group or pool has ended, its moved jobs are simply shown in its row again.
  pruneMoved() {
    const moved = this.movedIds();
    const listed = new Set(this.jobs.map(job => job.id));
    const gone = new Set([...moved].filter(id => !listed.has(id)));
    if (!gone.size) return;
    for (const id of gone) this.moved.delete(id);
    this.saveMoved(gone);
  }

  // Show the effect of rm / clean at once, before jobrun has finished and the list is read again.
  drop(predicate) {
    const gone = new Set(this.jobs.filter(predicate).map(job => job.id));
    if (!gone.size) return;
    this.jobs = this.jobs.filter(job => !gone.has(job.id));
    this.groups = this.groups.filter(g => this.jobs.some(job => job.group === g.name));
    this.render(true);
  }

  // Messages for the events in jobboard.notifyOn: a job ended (done / error / stopped / cancelled; a group member
  // that succeeded only through its group's message), started to stall, reported a problem (JOBRUN_EVENT), or had
  // its log cut.
  notify() {
    const seen = this.previous;
    this.previous = new Map([
      ...this.jobs.map(job => [job.id, { status: job.status, stalled: job.stalled, log: Boolean(logNote(job)), events: job.event_count || 0 }]),
      ...this.groups.map(g => [`group:${g.name}`, { status: g.status }])]);
    const events = notifyEvents();
    if (!seen.size || !events.size) return;
    const EVENT = { done: 'done', ended: 'done', error: 'error', lost: 'error', stopped: 'stopped', stopping: 'stopped', cancelled: 'cancelled' };
    const withLog = (show, text, job) => job.log ? show(text, 'Open Log').then(choice => { if (choice) openLog(job); }) : show(text);
    const pools = new Set(this.jobs.filter(job => job.kind === 'pool').map(job => job.id));
    for (const job of this.jobs) {
      const before = seen.get(job.id);
      if (!before) continue;
      const label = `${job.kind === 'pool' ? 'Pool' : 'Job'} "${job.name}"${job.group ? ` (${job.group})` : ''}`;
      if (pools.has(job.pool)) {  // its end, failure, stall and events reach the user through its pool's row
        if (logNote(job) && !before.log && events.has('logTrimmed')) withLog(vscode.window.showInformationMessage, `${label}: log ${logNote(job)}`, job);
        continue;
      }
      if (ACTIVE.has(before.status) && !ACTIVE.has(job.status) && events.has(EVENT[job.status]) && !job.closed
          && !(job.group && job.status === 'done')) {
        const outcome = job.reason ? `${job.status}: ${job.reason}` : job.status;
        withLog(job.status === 'done' ? vscode.window.showInformationMessage : vscode.window.showWarningMessage,
          `${label} ${outcome}${job.elapsed_s != null ? ` after ${duration(job.elapsed_s)}` : ''}`, job);
      }
      if (job.stalled && !before.stalled && events.has('stalled')) {
        withLog(vscode.window.showWarningMessage, `${label} may hang: ${stallText(job)}`, job);
      }
      if ((job.event_count || 0) > (before.events || 0) && events.has('event')) {
        const newest = (job.events || []).slice(-1)[0];
        const more = job.event_count - (before.events || 0) > 1 ? ` (+${job.event_count - (before.events || 0) - 1} more)` : '';
        if (newest) withLog(newest.level === 'error' ? vscode.window.showErrorMessage : vscode.window.showWarningMessage,
          `${label} reported ${newest.level === 'error' ? 'an error' : 'a warning'}: ${newest.message}${more}`, job);
      }
      if (logNote(job) && !before.log && events.has('logTrimmed')) {
        withLog(vscode.window.showInformationMessage, `${label}: log ${logNote(job)}`, job);
      }
    }
    for (const g of this.groups) {
      const before = seen.get(`group:${g.name}`);
      if (!before || !ACTIVE.has(before.status) || ACTIVE.has(g.status) || !events.has(g.failed ? 'error' : 'done')) continue;
      const counts = Object.entries(g.counts || {}).map(([status, n]) => `${n} ${status}`).join(', ');
      const text = `Group "${g.name}" finished after ${duration(g.elapsed_s)}: ${counts}`;
      (g.failed ? vscode.window.showWarningMessage : vscode.window.showInformationMessage)(text);
    }
  }

  // Free space on the disks with the registry and with the logs of running jobs (jobboard.diskWarnGB); a message
  // the first time a disk runs low in this window.
  async checkDisks() {
    const limit = (config().get('diskWarnGB') || 0) * 2 ** 30;
    this.lowDisks = [];
    if (!limit || !fs.promises.statfs) return;
    const registry = config().get('registry') || process.env.JOBRUN_HOME || path.join(os.homedir(), '.jobs');
    const dirs = new Map([[registry, 'registry']]);
    for (const job of this.jobs) if (ACTIVE.has(job.status) && job.log) dirs.set(path.dirname(job.log), 'logs');
    const devices = new Map();
    for (const [dir, what] of dirs) {
      try {
        const device = fs.statSync(dir).dev;
        if (devices.has(device)) { devices.get(device).what.add(what); continue; }
        const info = await fs.promises.statfs(dir);
        devices.set(device, { dir, free: info.bavail * info.bsize, what: new Set([what]) });
      } catch (err) { /* not mounted here (e.g. a Slurm node's local disk) */ }
    }
    this.warned = this.warned || new Set();
    for (const [device, disk] of devices) {
      if (disk.free >= limit) { this.warned.delete(device); continue; }
      this.lowDisks.push(disk);
      if (!this.warned.has(device)) {
        this.warned.add(device);
        vscode.window.showWarningMessage(`Low disk space: ${bytes(disk.free)} free on the disk of ${disk.dir} (${[...disk.what].join(', ')}). Jobs may fail to write their output.`);
      }
    }
  }

  updateStatusBar() {
    const mode = config().get('statusBar');
    const running = this.jobs.filter(job => job.kind !== 'pool' && (mode === 'active' ? ACTIVE.has(job.status) : job.status === 'running'));
    if (mode === 'hidden' || !running.length) return this.statusBar.hide();
    this.statusBar.text = `$(pulse) ${running.length} job${running.length > 1 ? 's' : ''}`;
    this.statusBar.tooltip = running.map(job => `${job.name}: ${describe(job, this.jobs)}`).join('\n');
    this.statusBar.show();
  }

  getTreeItem(element) {
    return this.stable.treeItem(element);
  }

  resolveTreeItem(item, element) {
    return this.stable.hover(item, element);
  }

  getChildren(element) {
    if (!element) this.events.fetched();
    return this.stable.children(element);
  }

  // The rows below element (undefined: the top rows); fromUpdate: asked by StableRows.update, not by VS Code, so not
  // a sign that VS Code shows element expanded.
  build(element, fromUpdate = false) {
    if (!element) {
      if (this.error) {
        const item = new vscode.TreeItem(`jobrun failed: ${this.error}`);
        item.iconPath = new vscode.ThemeIcon('error');
        item.tooltip = this.error;
        return [item];
      }
      if (!this.loaded) return [new vscode.TreeItem('Loading…')];
      const untracked = this.untracked && this.untracked.length ? [untrackedSection(this.untracked)] : [];
      if (!this.jobs.length) return untracked;  // none: shows the welcome content (Run Demo, Set Up) from package.json
      const warnings = (this.lowDisks || []).map(diskItem);
      // a pool's workers are listed under the pool
      const pools = new Set(this.jobs.filter(job => job.kind === 'pool').map(job => job.id));
      const top = this.jobs.filter(job => !pools.has(job.pool));
      const moved = this.movedIds();
      const isMoved = job => moved.has(job.id) && !ACTIVE.has(job.status);
      // a running group with moved jobs: its running part, and its finished part (finishedPart) as an entry of its own
      const groupEntries = (g, prefix) => {
        const members = top.filter(job => job.group === g.name);
        if (!ACTIVE.has(g.status)) return [{ ...g, members, prefix }];
        const out = members.filter(isMoved);
        const running = { ...g, members: members.filter(job => !out.includes(job)), prefix, moved: out.length };
        return out.length ? [running, finishedPart(g, `group:${g.name}`, out, prefix, g.jobs)] : [running];
      };
      // a running pool's moved workers: the pool's finished part (its row under Running lists the others)
      const poolParts = (jobs, prefix) => jobs.filter(job => job.kind === 'pool' && ACTIVE.has(job.status)).flatMap(pool => {
        const members = this.jobs.filter(job => job.pool === pool.id);
        const out = members.filter(isMoved);
        return out.length ? [finishedPart(pool, `pool:${pool.id}`, out, prefix, members.length)] : [];
      });
      const entries = (jobs, prefix = '') => {
        const ids = new Set(jobs.map(job => job.id));
        return [
          ...this.groups.flatMap(g => groupEntries(g, prefix))
            .map(g => ({ ...g, members: g.members.filter(job => ids.has(job.id)) }))
            .filter(g => g.members.length),
          ...jobs.filter(job => !job.group),
          ...poolParts(jobs, prefix),
        ];
      };
      const active = list => list.filter(e => ACTIVE.has(e.status)).sort((a, b) => b.started - a.started);
      const finished = list => list.filter(e => !ACTIVE.has(e.status))
        .sort((a, b) => (b.ended || b.started) - (a.ended || a.started));
      const grouping = config().get('groupBy');
      if (grouping === 'none') {
        const all = entries(top);
        return [...warnings, ...entryItems([...active(all), ...finished(all)], this.jobs), ...untracked];
      }
      if (grouping === 'host') {
        const hostOf = job => job.kind === 'pool' ? 'pools' : job.host || 'unknown';
        const hosts = [...new Set(top.map(hostOf))];
        const sections = hosts.map(host => {
          const list = entries(top.filter(job => hostOf(job) === host), `${host}/`);
          return { host, list: [...active(list), ...finished(list)], busy: active(list).length };
        }).sort((a, b) => (b.busy > 0) - (a.busy > 0) || a.host.localeCompare(b.host, undefined, { numeric: true }));
        return [...warnings, ...sections.map(sec => section(sec.host, sec.list, sec.busy > 0, true)), ...untracked];
      }
      const all = entries(top);
      return [...warnings, section('Running', active(all), true), section('Finished', finished(all), false), ...untracked];
    }
    if (element.untracked) return element.untracked.map(untrackedItem);
    const item = job => jobItem(job, this.jobs);
    const entry = element.group || element.job;
    // a row VS Code shows expanded (e.g. restored after a reload) without an expand event: redraw it split
    if (!fromUpdate && entry && entry.id && !expandedRows.has(entry.id)) {
      expandedRows.add(entry.id);
      if (progressSplit(entry, this.jobs)) setTimeout(() => this.render(true), 0);
    }
    const progress = entry && progressSplit(entry, this.jobs) ? [progressItem(entry, this.jobs)] : [];
    if (element.entries) return element.ordered ? entryItems(element.entries, this.jobs) : [
      ...element.entries.filter(e => e.members).map(g => groupItem(g, this.jobs)),
      ...dependencyOrder(element.entries.filter(e => !e.members)).map(item)];
    // a finished part's rows get ids of their own: VS Code tracks rows by id, and a row that keeps its id under another
    // parent can be drawn in its old place
    const partItem = job => jobItem(job, this.jobs, `${element.id}/`);
    if (element.group) return [...progress, ...dependencyOrder(element.group.members).map(element.group.part ? partItem : item)];
    if (element.job && element.job.kind === 'pool') {
      // a running pool leaves out the workers moved to its finished part
      const moved = ACTIVE.has(element.job.status) ? this.movedIds() : new Set();
      const members = dependencyOrder(this.jobs.filter(job => job.pool === element.job.id
        && !(moved.has(job.id) && !ACTIVE.has(job.status))));
      const monitor = job => job.role === 'monitor';
      return [...progress, ...detailItems(element.job, element.id),
        ...[...members.filter(monitor), ...members.filter(job => !monitor(job))].map(item)];
    }
    if (element.job) return [...progress, ...stageItems(element.job, element.id), ...detailItems(element.job, element.id)];
    return [];
  }
}

// Flat list; a job that waits for others (--after) comes after them, so a chain reads top to bottom.
function dependencyOrder(jobs) {
  const byId = new Map(jobs.map(job => [job.id, job]));
  const placed = new Set();
  const ordered = [];
  const place = job => {
    if (placed.has(job.id)) return;
    placed.add(job.id);
    for (const dep of job.after || []) if (byId.has(dep)) place(byId.get(dep));
    ordered.push(job);
  };
  jobs.forEach(place);
  return ordered;
}

// base: the id of the job's row
function stageItems(job, base = job.id) {
  const now = Date.now() / 1000;
  return (job.stages || []).map((stage, index) => {
    const item = new vscode.TreeItem(`${index + 1}. ${stage.name}`);
    item.id = `${base}-stage-${index}`;
    // a finished stage without an end time was read from an old log: its duration is unknown
    const time = stage.started && (stage.ended || stage.status === 'running') ? duration((stage.ended || now) - stage.started) : '';
    item.description = stage.status === 'pending' ? 'pending' : [progressText(stage), time].filter(Boolean).join(' · ');
    const [icon, color] = stage.status === 'pending' ? ['circle-outline', undefined] : ICONS[stage.status] || ['circle-outline'];
    item.iconPath = new vscode.ThemeIcon(icon, color && new vscode.ThemeColor(color));
    return item;
  });
}

// ordered: keep the entries' order (running first) instead of groups first, then jobs in dependency order
function section(label, entries, expanded, ordered = false) {
  const item = new vscode.TreeItem(`${label} (${entries.length})`,
    expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
  item.id = `section-${label}`;
  item.entries = entries;
  item.ordered = ordered;
  if (ordered) item.iconPath = new vscode.ThemeIcon('server');
  return item;
}

function entryItems(entries, jobs) {
  return entries.map(e => e.members ? groupItem(e, jobs) : jobItem(e, jobs));
}

// ---------------------------------------------------------------- untracked Slurm jobs
// Your Slurm jobs that were started without jobrun (`jobrun untracked`): Slurm tells their state, node and times, but
// without a log the board has no progress, no stall check and no notification for them until they are tracked.
function untrackedSection(jobs) {
  const item = new vscode.TreeItem(`Untracked Slurm jobs (${jobs.length})`, vscode.TreeItemCollapsibleState.Collapsed);
  item.id = 'section-untracked';
  item.untracked = jobs;
  item.contextValue = 'untracked-section';
  item.iconPath = new vscode.ThemeIcon('eye');
  item.tooltip = new vscode.MarkdownString('Your Slurm jobs that were started without jobrun (plain `sbatch`, `srun`, '
    + '`salloc`). Slurm reports their state and times only: **Track** puts one on the board with its log, progress and '
    + 'notifications (`jobrun track --slurm ID`); **Hide** leaves one out of this list.');
  return item;
}

function untrackedText(job) {
  const now = Date.now() / 1000;
  const limit = job.time_limit_s ? `limit ${duration(job.time_limit_s)}` : '';
  if (job.state === 'pending') {
    const start = job.expected_start ? `starts ${clock(job.expected_start)}` : '';
    return [`pending${job.reason ? ` (${job.reason})` : ''}`, start, limit];
  }
  const since = job.started ? duration(Math.max(0, now - job.started)) : '';
  // completing: ended, but its node has not released it yet
  if (job.state === 'completing') return ['stopping', job.nodes];  // ended; its time since the start says little
  return [job.state, job.nodes, since, job.state === 'running' ? limit : ''];
}

function untrackedItem(job) {
  const item = new vscode.TreeItem(job.name || `slurm ${job.slurm_id}`);
  item.id = `untracked:${job.slurm_id}`;
  item.slurmJob = job;
  item.contextValue = 'untracked';
  item.description = [...untrackedText(job), `slurm ${job.slurm_id}`].filter(Boolean).join(' · ');
  const icon = { running: 'server-process', pending: 'clock', completing: 'debug-stop' }[job.state] || 'circle-outline';
  item.iconPath = new vscode.ThemeIcon(icon);
  const rows = [
    ['state', untrackedText(job)[0]], ['partition', job.partition], ['nodes', job.nodes],
    ['submitted', job.submitted && new Date(job.submitted * 1000).toLocaleString()],
    ['started', job.started && new Date(job.started * 1000).toLocaleString()],
    ['expected start', job.expected_start && new Date(job.expected_start * 1000).toLocaleString()],
    ['time limit', job.time_limit],
    ['allocation', [job.cpus && `${job.cpus} CPU`, job.mem && bytes(job.mem), job.gpus && `${job.gpus} GPU`].filter(Boolean).join(' · ')],
    ['cwd', job.cwd], ['output', job.stdout],
  ].filter(([, value]) => value);
  const tip = new vscode.MarkdownString();
  tip.appendMarkdown('**');
  tip.appendText(job.name || '');
  tip.appendMarkdown(`** (slurm ${job.slurm_id}) — started without jobrun\n\n`);
  for (const [key, value] of rows) tip.appendMarkdown(`${key}: \`${value}\`  \n`);
  tip.appendMarkdown('\n*Slurm reports its state and times only. **Track** puts it on the board with its log, progress '
    + `and notifications (\`jobrun track --slurm ${job.slurm_id}\`); **Hide** leaves it out of this list.*`);
  item.tooltip = tip;
  return item;
}

function diskItem(disk) {
  const item = new vscode.TreeItem(`Low disk space: ${bytes(disk.free)} free`);
  item.id = `disk:${disk.dir}`;
  item.description = `${disk.dir} (${[...disk.what].join(', ')})`;
  item.tooltip = `The disk of ${disk.dir} has ${bytes(disk.free)} free, less than jobboard.diskWarnGB. Jobs may fail to write their output.`;
  item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.orange'));
  return item;
}

function groupItem(group, jobs) {
  const item = new vscode.TreeItem(group.name, vscode.TreeItemCollapsibleState.Collapsed);
  item.id = group.part ? `${group.prefix || ''}${group.key}:${group.part}` : `${group.prefix || ''}group:${group.name}`;
  item.group = group;
  group.id = item.id;
  let [, color] = ICONS[group.status] || [];
  if (group.degraded && ACTIVE.has(group.status)) color = DEGRADED_COLORS[group.degraded];
  item.iconPath = new vscode.ThemeIcon('layers', color && new vscode.ThemeColor(color));
  if (group.part === 'finished') {
    const counts = Object.entries(group.counts).map(([status, n]) => `${n} ${status}`).join(', ');
    item.description = [`${group.members.length} of ${group.of} jobs: ${counts}`, 'rest still running', `ended ${clock(group.ended)}`].join(' · ');
    const what = group.key.startsWith('pool:') ? 'pool' : 'group';
    item.tooltip = `${group.name}: ${counts}\nFinished jobs moved here from the ${what}'s row under Running; the two rows ` +
      `become one again when the whole ${what} has ended.`;
    item.contextValue = 'group-part';
    return item;
  }
  item.description = describe(group, jobs, progressSplit(group, jobs) ? 'head' : 'all');
  item.tooltip = `${group.name}: ${group.status}\n${describe(group, jobs)}` +
    (group.moved ? `\n${group.moved} finished job${group.moved === 1 ? '' : 's'} moved to Finished` : '');
  item.contextValue = ACTIVE.has(group.status) ? `group-active${movableNow.owners.has(`group:${group.name}`) ? '-movable' : ''}` : 'group-finished';
  return item;
}

// idPrefix: for a row outside its usual place (a finished part), so that it does not share the id of its usual row
function jobItem(job, jobs = [], idPrefix = '') {
  const item = new vscode.TreeItem(job.name, vscode.TreeItemCollapsibleState.Collapsed);
  item.id = `${idPrefix}${job.id}`;
  item.job = job;
  item.description = describe(job, jobs, progressSplit(job, jobs) ? 'head' : 'all');
  item.tooltip = tooltip(job);
  let [icon, color] = job.stalled ? ['sync~spin', 'charts.orange'] : ICONS[job.status] || ['circle-outline', undefined];
  if (job.degraded && ACTIVE.has(job.status)) color = DEGRADED_COLORS[job.degraded];
  // a pool's members while they run: a gear for workers, an eye for monitors, so they read as parts of the pool
  if (job.pool && job.status === 'running') icon = job.role === 'monitor' ? 'eye' : 'gear~spin';
  item.iconPath = new vscode.ThemeIcon(icon, color && new vscode.ThemeColor(color));
  if (job.kind === 'pool' && job.incomplete) item.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('charts.yellow'));
  // a pool no job has joined runs nothing: it can be removed at once
  const empty = job.kind === 'pool' && !(job.workers || []).length && !(job.monitors || []).length;
  item.contextValue = `${job.kind === 'pool' ? 'pool' : 'job'}-${ACTIVE.has(job.status) && !empty ? 'active' : 'finished'}${job.closed ? '-closed' : ''}`;
  // a finished job in a running group's or pool's row, or a running pool with such workers: "Move to Finished"
  if (movableNow.jobs.has(job.id) || (item.contextValue === 'pool-active' && movableNow.owners.has(`pool:${job.id}`))) {
    item.contextValue += '-movable';
  }
  return item;
}

// Detail rows just copied by a click: they show a check mark for a moment, so the click visibly did something.
const copiedRows = new Set();
const COPIED_MS = 1500;

function copyToClipboard(provider, text, what, rowId) {
  vscode.env.clipboard.writeText(text);
  vscode.window.setStatusBarMessage(`$(check) Copied ${what}`, COPIED_MS * 2);
  if (!rowId) return;
  copiedRows.add(rowId);
  provider.render(true);
  setTimeout(() => {
    copiedRows.delete(rowId);
    provider.render(true);
  }, COPIED_MS);
}

// base: the id of the job's row
function detailItems(job, base = job.id) {
  const where = job.kind === 'pool' ? (job.hosts || []).join(', ')
    : [job.host, job.slurm_id && `slurm ${job.slurm_id}`, job.pid && `pid ${job.pid}`].filter(Boolean).join(', ');
  const details = [
    ['id', job.id, 'tag'], ['after', (job.after_names || []).join(', '), 'debug-step-into'], ['where', where, 'server'], ['started', job.started && new Date(job.started * 1000).toLocaleString(), 'calendar'],
    ['cmd', job.cmd, 'terminal'], ['cwd', job.cwd, 'folder'], ['log', job.log, 'output'], ['log size', logNote(job), 'warning'],
    ['last', job.last_line, 'note'],
  ];
  return details.filter(([, value]) => value).map(([key, value, icon]) => {
    const item = new vscode.TreeItem(key);
    item.id = `${base}-${key}`;
    item.description = String(value);
    item.tooltip = String(value);
    item.iconPath = new vscode.ThemeIcon(icon);
    if (key === 'log') item.command = { command: 'jobboard.openLog', title: 'Open Log', arguments: [{ job }] };
    if (key === 'cwd') item.command = { command: 'jobboard.openFolder', title: 'Reveal', arguments: [{ job }] };
    if (key === 'id') {
      item.command = { command: 'jobboard.copyId', title: 'Copy Job ID', arguments: [{ job, rowId: item.id }] };
      item.tooltip = `${value}\n\nClick to copy`;
    }
    if (key === 'cmd') {
      item.command = { command: 'jobboard.copyCommand', title: 'Copy Command', arguments: [{ job, rowId: item.id }] };
      item.tooltip = `${value}\n\nClick to copy`;
    }
    if (key === 'where' && (job.pid || job.slurm_id)) {
      item.command = { command: 'jobboard.copyPid', title: 'Copy PID', arguments: [{ job, rowId: item.id }] };
      item.tooltip = `${value}\n\nClick to copy the ${job.pid ? 'pid' : 'Slurm job id'}`;
    }
    if (copiedRows.has(item.id)) {
      item.description = 'copied to clipboard';
      item.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('charts.green'));
    }
    return item;
  });
}

// ---------------------------------------------------------------- columns
// Tree rows use the proportional UI font, so rows that should read as a grid pad each cell to the widest cell of its
// column. Widths are estimates in em, averaged over the humanist UI fonts VS Code uses (Segoe UI, San Francisco,
// Ubuntu / Noto Sans), and the padding consists of figure spaces (the width of a digit) and punctuation spaces (the
// width of a period), which HTML does not collapse. Digits, spaces and the fixed words of a column cost no error;
// only cells with letters (names) are estimated, to within a few pixels. Emoji count the same in every row of a
// column, so their width cancels.

const CHAR_EM = {};
for (const [chars, em] of [
  ['0123456789#$?', 0.556], ['bdghnpqu', 0.59], ['a', 0.54], ['c', 0.47], ['e', 0.55], ['o', 0.58], ['s', 0.45],
  ['ijl\'', 0.25], ['f', 0.31], ['t', 0.34], ['r', 0.37], ['k', 0.51], ['vxy', 0.5], ['z', 0.46], ['m', 0.89],
  ['w', 0.77], [' ', 0.26], ['.,:;!|', 0.26], ['/', 0.33], ['-', 0.32], ['_', 0.45], ['()[]', 0.31],
  ['A', 0.65], ['B', 0.62], ['C', 0.63], ['D', 0.7], ['E', 0.53], ['F', 0.5], ['G', 0.7], ['H', 0.72], ['I', 0.28],
  ['J', 0.27], ['K', 0.6], ['L', 0.5], ['M', 0.87], ['N', 0.74], ['OQ', 0.74], ['P', 0.58], ['R', 0.61], ['S', 0.53],
  ['T', 0.55], ['U', 0.71], ['V', 0.62], ['W', 0.93], ['X', 0.6], ['Y', 0.57], ['Z', 0.56],
  ['+=<>~', 0.58], ['%', 0.82], ['*', 0.45], ['·', 0.3], ['…', 0.85], ['█░', 0.64],
]) for (const ch of chars) CHAR_EM[ch] = em;
CHAR_EM['\u2007'] = CHAR_EM['0'];
CHAR_EM['\u2008'] = CHAR_EM['.'];
const FIGURE_SPACE = ' ';  // as wide as a digit
const PUNCT_SPACE = ' ';  // as wide as a period

function textWidth(text) {
  let width = 0;
  for (const ch of String(text)) width += CHAR_EM[ch] ?? (ch.codePointAt(0) >= 0x2600 ? 1.25 : 0.556);
  return width;
}

function withoutPadding(text) {
  return String(text).replace(/[\u2007\u2008]+$/, '');
}

function spaces(em) {
  const figures = Math.max(0, Math.floor((em + 0.14) / CHAR_EM['0']));
  return FIGURE_SPACE.repeat(figures) + (em - figures * CHAR_EM['0'] >= 0.14 ? PUNCT_SPACE : '');
}

// rows: arrays of cells; a cell is a string or { text, right: true } (right-aligned, e.g. numbers). seps[i] goes
// before column i (default two spaces). Returns one string per row; the last column is not padded.
function grid(rows, seps = []) {
  const n = Math.max(0, ...rows.map(r => r.length));
  const text = cell => (cell == null ? '' : typeof cell === 'string' ? cell : cell.text);
  const widths = [...Array(n).keys()].map(i => Math.max(0, ...rows.map(r => textWidth(text(r[i])))));
  return rows.map(r => [...Array(n).keys()].map(i => {
    const value = text(r[i]);
    const gap = i === n - 1 && !(r[i] && r[i].right) ? '' : spaces(widths[i] - textWidth(value));
    return (i ? seps[i] ?? '  ' : '') + (r[i] && r[i].right ? gap + value : value + gap);
  }).join('').replace(/[  ]+$/, ''));
}

// Pad the labels of sibling rows to the same width, so their descriptions start in one column.
// Idempotent: rows that are drawn again (e.g. re-expanded) are not padded twice.
function alignLabels(items) {
  for (const item of items) setLabel(item, withoutPadding(labelOf(item)));
  const width = Math.max(0, ...items.map(item => textWidth(labelOf(item))));
  for (const item of items) setLabel(item, labelOf(item) + spaces(width - textWidth(labelOf(item))));
  return items;
}

// ---------------------------------------------------------------- filter
// The filter of the Resources view (button in the title bar): only rows whose text (label, description
// and tooltip: node, job, user, GPU model, partition, ...) contains the query, with the rows above them, expanded. A row
// that matches itself keeps all its rows below (collapsed). The ids carry the query, so VS Code expands the rows anew
// for each query instead of restoring what was expanded before.

function rowText(item) {
  const tooltip = item.tooltip && typeof item.tooltip === 'object' ? item.tooltip.value : item.tooltip || '';
  return `${labelOf(item)} ${item.description || ''} ${tooltip}`.replace(/[\u2007\u2008\s]+/g, ' ').toLowerCase();
}

function expandable(item) {
  return item.collapsibleState && item.collapsibleState !== vscode.TreeItemCollapsibleState.None;
}

function anyMatch(provider, item, query) {
  return rowText(item).includes(query) || (expandable(item) && provider.rows(item).some(child => anyMatch(provider, child, query)));
}

// provider: rows(element) gives the unfiltered rows, filter the lowercase query, data / error its state
function filteredRows(provider, element) {
  const rows = provider.rows(element);
  const query = provider.filter;
  if (!query || !provider.data || provider.error || (element && element.unfiltered)) return rows;
  const kept = [];
  for (const item of rows) {
    const own = rowText(item).includes(query);
    if (!own && !(expandable(item) && provider.rows(item).some(child => anyMatch(provider, child, query)))) continue;
    item.unfiltered = own;
    item.baseId = item.baseId || item.id;
    if (item.baseId) item.id = `${item.baseId}~filter:${query}`;
    if (!own) item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    kept.push(item);
  }
  if (!element && provider.view) provider.view.message = kept.length ? `Filter: "${query}"` : `Nothing matches "${query}"`;
  return kept;
}

// The filter's input box: filters while typing; the query stays when the box closes.
function editFilter(provider, contextKey, title) {
  const box = vscode.window.createInputBox();
  box.title = title;
  box.placeholder = 'node, job, user, GPU model, partition, …';
  box.value = provider.filter || '';
  box.onDidChangeValue(value => setFilter(provider, contextKey, value));
  box.onDidAccept(() => box.hide());
  box.onDidHide(() => box.dispose());
  box.show();
}

function setFilter(provider, contextKey, text) {
  provider.filter = text.trim().replace(/\s+/g, ' ').toLowerCase();
  vscode.commands.executeCommand('setContext', contextKey, Boolean(provider.filter));
  if (!provider.filter && provider.view) provider.view.message = undefined;
  provider.events.fire(true);
}

// Long job names would push every row's columns far right: keep the start and the end, which tell runs apart.
function shortName(name, max = 26) {
  return name.length <= max ? name : `${name.slice(0, Math.ceil(max / 2) - 1)}…${name.slice(-Math.floor(max / 2))}`;
}

const right = text => ({ text, right: true });

// What a node's children are (jobboard.resourcesNodeDetails): one row per resource with the jobs below, or the jobs
// directly.
function nodeDetails() {
  return config().get('resourcesNodeDetails') === 'jobs' ? 'jobs' : 'resources';
}

// A row label as text, also when it is a highlighted label ({ label, highlights }).
function labelOf(item) {
  return item.label && typeof item.label === 'object' ? item.label.label : item.label;
}

function setLabel(item, text) {
  if (item.label && typeof item.label === 'object') item.label = { ...item.label, label: text };
  else item.label = text;
}

function bytes(n) {
  if (n == null) return '?';
  for (const [unit, scale] of [['T', 2 ** 40], ['G', 2 ** 30], ['M', 2 ** 20]]) if (n >= scale) return `${+(n / scale).toPrecision(3)}${unit}`;
  return n > 0 ? `${Math.round(n / 1024)}K` : '0';
}

function cores(n) {
  return n == null ? '?' : `${+n.toFixed(n >= 10 ? 0 : 1)}`;
}

const SOURCES = { slurm: 'Slurm allocation', budget: 'declared (JOBRUN_BUDGET line or --cpus/--mem/--gpus)', cgroup: 'cgroup limit (e.g. systemd-run MemoryMax)' };

function resourceItem(id, label, fraction, text, tooltip, icon) {
  const item = new vscode.TreeItem(label);
  item.id = id;
  item.description = fraction != null ? `${bar(fraction)} ${text}` : text;
  item.tooltip = tooltip || text;
  item.iconPath = typeof icon === 'string' ? new vscode.ThemeIcon(icon) : icon;
  return item;
}

// A job jobrun measures: what it reserved, from where, and how its use is measured.
function jobTooltip(job) {
  const r = job.reserved;
  return `${job.name} (${job.id})${job.group ? `\ngroup: ${job.group}` : ''}\n` +
    (r ? `reserved: ${cores(r.cpus)} CPUs · ${bytes(r.mem)} RAM · ${cores(r.gpus)} GPU\nfrom: ${r.source.split('+').map(k => SOURCES[k] || k).join(', ')}`
      : 'No budget: not a Slurm job, no JOBRUN_BUDGET line or --cpus/--mem/--gpus, no cgroup limit.') +
    (job.kind === 'slurm' ? '\nUsage from sstat.' : '\nRAM is the resident memory of its processes (shared pages count once per process).');
}

function runningIcon(job) {
  const running = job.pool ? (job.role === 'monitor' ? 'eye' : 'gear~spin') : 'sync~spin';  // as in the Jobs view
  return new vscode.ThemeIcon(running, new vscode.ThemeColor('charts.blue'));
}

function plainItem(id, label, description, tooltip, icon, cells) {
  const item = new vscode.TreeItem(label);
  item.id = id;
  item.description = description;
  if (cells) item.cells = cells;
  item.tooltip = tooltip;
  item.iconPath = new vscode.ThemeIcon(icon);
  return item;
}

// From `jobrun res`: how much of a node's CPU, RAM and GPUs is taken (`held`: each of your jobs counts the larger of
// what it uses and what it reserved, everything else the larger of others' Slurm allocations and its use); a GPU
// counts the larger of its utilization and its VRAM in use.
function resourceFractions(res) {
  const held = taken(res);
  const of = (value, total) => total ? (value || 0) / total : null;
  const gpus = (res.gpus || []).map(gpuFraction);
  const measured = gpus.length ? gpus.reduce((sum, v) => sum + v, 0) / gpus.length : 0;
  return {
    cpus: of(held.cpus, res.cpus),
    mem: of(held.mem, res.mem_total),
    gpus: res.gpu_count ? Math.max((held.gpus || 0) / res.gpu_count, measured) : undefined,
  };
}

function taken(res) {
  return res.held || res.reserved || { cpus: 0, mem: 0, gpus: 0 };
}

function gpuFraction(gpu) {
  return Math.max(gpu.util / 100, gpu.vram_total ? gpu.vram / gpu.vram_total : 0);
}

// Each GPU's state from `jobrun cluster` (node_gpus and GPU_BUSY in jobrun.py): its light state.
const GPU_LIGHTS = { free: [null, 'free'], light: [null, 'light'], busy: [null, 'busy'] };

// A light in text (node rows, tooltips), as jobboard.resourcesTextLights says: a colored emoji (blue and yellow
// for the color-blind scheme), a shape (empty, half, full, dashed) or nothing.
const TEXT_LIGHTS = {
  colored: { free: '🟢', light: '🟠', busy: '🔴', grey: '⚪' },
  coloredBlind: { free: '🔵', light: '🟡', busy: '🔴', grey: '⚪' },
  shapes: { free: '○', light: '◒', busy: '●', grey: '◌' },
};

function textLight(state) {
  const mode = config().get('resourcesTextLights');
  if (mode === 'none') return '';
  if (mode === 'shapes') return TEXT_LIGHTS.shapes[state];
  return TEXT_LIGHTS[config().get('lightColors') === 'colorBlind' ? 'coloredBlind' : 'colored'][state];
}

// The rule a light follows, with the lights as text shows them, or in words.
function lightRule() {
  const [free, light, busy] = ['free', 'light', 'busy'].map(textLight);
  return free ? `${free} up to 20% taken, ${light} up to 80%, ${busy} above.`
    : 'A light is empty up to 20% taken, half full up to 80%, full above.';
}

function gpuRule() {
  const [free, light, busy] = ['free', 'light', 'busy'].map(textLight);
  return (free ? `Each GPU: ${free} free, ${light} held with utilization and VRAM below 50%, ${busy} either at 50% or more`
    : 'Each GPU: empty when free, half full when held with utilization and VRAM below 50%, full when either is at 50% or more') +
    ', or held by a job whose use cannot be measured (other users\' Slurm jobs).';
}

// A node's GPUs, one entry each; a host Slurm does not list has only jobrun's NVML measurement of it.
function gpuList(node) {
  if (node.gpu_list) return node.gpu_list;
  return ((node.res || {}).gpus || []).map(g => ({ index: g.index, model: g.name, util: g.util, vram: g.vram,
    vram_total: g.vram_total, users: [], slurm_id: null, mine: false, measured: true,
    state: gpuFraction(g) >= 0.5 ? 'busy' : g.util > 0 ? 'light' : 'free' }));
}

// VRAM 4.7/48G: in use of the total, both in the total's unit.
function vramText(used, total) {
  if (used == null) return '';
  if (!total) return `VRAM ${bytes(used)}`;
  const [unit, scale] = [['T', 2 ** 40], ['G', 2 ** 30], ['M', 2 ** 20], ['K', 1024]].find(([u, s]) => total >= s || u === 'K');
  const value = used / scale;
  return `VRAM ${value < 10 ? value.toFixed(1) : Math.round(value)}/${Math.round(total / scale)}${unit}`;
}

// One light for a node's GPUs, that of its freest GPU; the use of its measured GPUs (VRAM of their total, mean
// utilization); and a bar fraction (a held GPU that cannot be measured counts full).
function gpuSummary(gpus) {
  const order = ['free', 'light', 'busy'];
  const state = gpus.length ? gpus.map(g => g.state).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] : 'free';
  const measured = gpus.filter(g => g.measured && g.state !== 'free');
  const parts = [];
  if (measured.length) {
    const totals = measured.filter(g => g.vram_total);
    parts.push(vramText(measured.reduce((s, g) => s + (g.vram || 0), 0),
      totals.length === measured.length ? totals.reduce((s, g) => s + g.vram_total, 0) : null));
    const utils = measured.filter(g => g.util != null);
    if (utils.length) parts.push(`UTL ${Math.round(utils.reduce((s, g) => s + g.util, 0) / utils.length)}%`);
  }
  const fractions = gpus.map(gpuUse);
  return { state, text: parts.filter(Boolean).join(' · '),
    fraction: fractions.length ? fractions.reduce((s, v) => s + v, 0) / fractions.length : null };
}

// How much of one GPU is used: the larger of utilization and VRAM in use; free 0, held but not measurable 1.
function gpuUse(gpu) {
  if (gpu.state === 'free') return 0;
  if (!gpu.measured) return 1;
  return Math.max((gpu.util || 0) / 100, gpu.vram_total ? (gpu.vram || 0) / gpu.vram_total : 0);
}

function gpuDescription(gpu) {
  const holder = ((gpu.users || []).join(', ') + (gpu.slurm_id ? ` (job ${gpu.slurm_id})` : '')).trim();
  return [gpu.state === 'free' ? `free${gpu.unseen ? ' (other users\' processes not seen)' : ''}` : holder || 'held',
    gpu.model || '', gpu.measured && gpu.state !== 'free' ? vramText(gpu.vram, gpu.vram_total) : '',
    gpu.measured && gpu.state !== 'free' && gpu.util != null ? `UTL ${Math.round(gpu.util)}%` : ''].filter(Boolean).join(' · ');
}

// A light shows how full something is by its shape, so it reads without color: an empty ring (free), a lower half
// (light), a full disc (busy), a dashed ring (unknown or unavailable). Its color comes from jobboard.lightColors.
const LIGHTS = [[0.2, 'free'], [0.8, 'light'], [Infinity, 'busy']];

// [text light, state] of a fraction taken
function light(fraction) {
  const state = fraction == null ? 'grey' : LIGHTS.find(([limit]) => fraction <= limit + 1e-9)[1];
  return [textLight(state), state];
}

// Light colors per state as [dark theme, light theme].
const LIGHT_PALETTES = {
  trafficLight: { free: ['#a3d9a5', '#5fae66'], light: ['#f5c28a', '#e0954a'], busy: ['#ee6b6b', '#d64545'] },
  colorBlind: { free: ['#9cc8f0', '#4a8fd0'], light: ['#f3d27c', '#d6a21e'], busy: ['#ee93a6', '#cf5f78'] },
  vivid: { free: ['#89d185', '#388a34'], light: ['#d18616', '#d18616'], busy: ['#f14c4c', '#e51400'] },
};
const LIGHT_GREY = ['#8f8f8f', '#8a8a8a'];

// The chosen palette; with "custom", each color of jobboard.lightCustomColors that is valid ("#rrggbb" for both
// themes, or [dark, light]), the traffic light's otherwise.
function lightColors() {
  const name = config().get('lightColors');
  const custom = name === 'custom' ? config().get('lightCustomColors') || {} : {};
  const palette = LIGHT_PALETTES[name] || LIGHT_PALETTES.trafficLight;
  const hex = c => typeof c === 'string' && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c.trim());
  const pick = value => {
    const pair = typeof value === 'string' ? [value, value] : value;
    return Array.isArray(pair) && pair.length === 2 && pair.every(hex) ? pair.map(c => c.trim()) : null;
  };
  const colors = { grey: LIGHT_GREY };
  for (const state of ['free', 'light', 'busy']) colors[state] = pick(custom[state]) || palette[state];
  return colors;
}

// The lower half of a circle of radius r around (8, 8), as two Bezier quarter circles (no arc flags to misread).
function lowerHalf(r) {
  const k = 0.5523 * r;
  const f = n => +n.toFixed(3);
  return `M${f(8 - r)} 8C${f(8 - r)} ${f(8 + k)} ${f(8 - k)} ${f(8 + r)} 8 ${f(8 + r)}` +
    `C${f(8 + k)} ${f(8 + r)} ${f(8 + r)} ${f(8 + k)} ${f(8 + r)} 8Z`;
}

// A light's SVG: large (a node), small (a resource) or lock (a node you cannot use; its body fills the same way).
function lightSvg(state, size, color) {
  let body;
  if (size === 'lock') {
    const shackle = `<path d="M5 7.5V5.2a3 3 0 0 1 6 0v2.3" fill="none" stroke="${color}" stroke-width="1.6"/>`;
    const outline = `<rect x="3.2" y="7.7" width="9.6" height="6.6" rx="1.1" fill="none" stroke="${color}" stroke-width="1.4"/>`;
    body = shackle + (state === 'busy' || state === 'grey' ? `<rect x="2.5" y="7" width="11" height="8" rx="1.5" fill="${color}"/>`
      : outline + (state === 'light' ? `<rect x="3.2" y="11" width="9.6" height="3.3" rx="0.6" fill="${color}"/>` : ''));
  } else {
    const [r, stroke] = size === 'large' ? [7, 1.5] : [4.5, 1.3];
    const ring = dash => `<circle cx="8" cy="8" r="${r - stroke / 2}" fill="none" stroke="${color}" stroke-width="${stroke}"${dash}/>`;
    body = state === 'busy' ? `<circle cx="8" cy="8" r="${r}" fill="${color}"/>`
      : state === 'light' ? `<path d="${lowerHalf(r)}" fill="${color}"/>${ring('')}`
        : ring(state === 'grey' ? ' stroke-dasharray="2 1.6"' : '');
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">${body}</svg>`;
}

// Light icons are written once per palette to their own folder, so that a new palette gets new file names (VS Code
// caches icons by path); folders of other palettes are removed.
let lightRoot = '';
const lightFolder = { key: null, dir: null, written: new Set() };

function lightIcon(state, size) {
  const colors = lightColors();
  const key = JSON.stringify(colors);
  if (lightFolder.key !== key) {
    const hash = require('crypto').createHash('sha1').update(key).digest('hex').slice(0, 10);
    const dir = path.join(lightRoot || path.join(os.tmpdir(), 'jobboard-lights'), hash);
    try {
      fs.mkdirSync(dir, { recursive: true });
      for (const other of fs.readdirSync(path.dirname(dir))) {
        if (other !== hash) fs.rmSync(path.join(path.dirname(dir), other), { recursive: true, force: true });
      }
    } catch (err) { /* icons are written below or fail visibly as missing icons */ }
    Object.assign(lightFolder, { key, dir, written: new Set() });
  }
  const file = theme => {
    const name = path.join(lightFolder.dir, `${state}-${size}-${theme}.svg`);
    if (!lightFolder.written.has(name)) {
      try { fs.writeFileSync(name, lightSvg(state, size, colors[state][theme === 'dark' ? 0 : 1])); } catch (err) { /* see above */ }
      lightFolder.written.add(name);
    }
    return vscode.Uri.file(name);
  };
  return { light: file('light'), dark: file('dark') };
}

// A node still releasing a job that ended (Slurm state COMPLETING, also as a flag: idle+completing).
function completing(node) {
  return /(^|\+)completing/.test(node.state || '');
}

// What Slurm says a node holds of a resource: its allocation; on this machine the larger of that and what it uses,
// since work started there outside Slurm reserves nothing.
function held(node, key) {
  return Math.max(node[`${key}_alloc`] || 0, (node.used || {})[key] || 0);
}

// What the view shows as taken: on a node jobrun measures (one that runs your jobs, and this machine) its `held`,
// which also counts what your jobs use beyond their reservation; elsewhere Slurm's allocation.
function nodeHeld(node, key) {
  return node.res ? taken(node.res)[key] || 0 : held(node, key);
}

function nodeFractions(node) {
  if (node.res) return resourceFractions(node.res);
  const of = key => node[key] ? held(node, key) / node[key] : null;
  return { cpus: of('cpus'), mem: of('mem'), gpus: node.gpus ? of('gpus') : undefined };
}

// The fraction a node's icon shows (jobboard.resourcesIcon) of its resources' fractions; GPUs count only on nodes
// that have them.
function iconFraction(f, mode) {
  const all = [f.cpus, f.mem, f.gpus].filter(v => v != null);
  if (!all.length) return null;
  if (mode === 'best') return Math.min(...all);
  if (mode === 'cpu') return f.cpus;
  if (mode === 'ram') return f.mem;
  if (mode === 'gpu' && f.gpus != null) return f.gpus;
  return Math.max(...(mode === 'gpu' ? [f.cpus, f.mem].filter(v => v != null) : all));
}

function limitText(seconds) {
  return seconds == null ? 'no limit' : duration(seconds);
}

function allocText(job) {
  return [`${cores(job.cpus)} CPU`, bytes(job.mem), job.gpus ? `${cores(job.gpus)} GPU` : ''].filter(Boolean).join(' · ');
}

const NODE_GROUPINGS = {
  sharedPartitions: 'Partitions with several nodes; the other nodes together',
  partitions: 'Every partition',
  gpuType: 'GPU model',
  none: 'No groups',
};
const NODE_ICONS = {
  worst: 'Fullest of CPU, RAM and GPU', best: 'Emptiest of CPU, RAM and GPU',
  gpu: 'GPU (nodes without GPUs: fuller of CPU and RAM)', cpu: 'CPU only', ram: 'RAM only',
};
const LIGHT_SCHEMES = {
  trafficLight: ['Traffic light', 'pastel green, orange, red'],
  colorBlind: ['Color-blind friendly', 'pastel blue, amber, rose'],
  vivid: ['Vivid', 'saturated green, orange, red'],
  custom: ['Custom…', 'your colors in jobboard.lightCustomColors'],
};
const TEXT_LIGHT_MODES = {
  colored: ['Colored', '🟢 🟠 🔴'], shapes: ['Shapes', '○ ◒ ●'], none: ['None', 'only the icons'],
};
const NODE_DETAILS = {
  resources: 'CPU, RAM and GPU rows, each with the jobs that hold it',
  jobs: 'The jobs directly; the node\'s row shows CPU, RAM and GPU',
};
// a node's resources: key in `jobrun cluster`, label, format, unit after the total
const NODE_RESOURCES = [['cpus', 'CPU', cores, ' CPUs'], ['mem', 'RAM', bytes, ''], ['gpus', 'GPU', cores, '']];

// ---------------------------------------------------------------- jobs on a node
// Every job on a node, each once: Slurm's running jobs (all users) with jobrun's measurement of yours, then the jobs
// jobrun runs there outside Slurm. A jobrun job inside a Slurm allocation (e.g. `jobrun run` in an sbatch script)
// is listed below that allocation.

function nodeEntries(node) {
  const runs = (node.res && node.res.jobs) || [];
  const placed = new Set();
  const entries = (node.jobs || []).map(job => {
    const own = runs.filter(r => r.slurm_id != null && String(r.slurm_id) === String(job.slurm_id));
    for (const r of own) placed.add(r.id);
    const run = own.find(r => r.kind === 'slurm') || null;
    return { key: `slurm:${job.slurm_id}`, slurm: job, run, inner: own.filter(r => r !== run), mine: job.mine || own.length > 0,
      stopping: Boolean(job.completing) || job.state === 'COMPLETING' };
  });
  entries.sort((a, b) => a.stopping - b.stopping || (a.slurm.ends || Infinity) - (b.slurm.ends || Infinity));
  for (const r of runs) if (!placed.has(r.id)) entries.push({ key: `run:${r.id}`, slurm: null, run: r, inner: [], mine: true });
  return entries;
}

// What jobrun measured of an entry: its own job, or the sum of the jobrun jobs inside its allocation.
function measuredOf(entry) {
  if (entry.run) return entry.run.measured ? entry.run : null;
  const inner = entry.inner.filter(r => r.measured);
  if (!inner.length) return null;
  const sum = key => inner.some(r => r[key] != null) ? inner.reduce((total, r) => total + (r[key] || 0), 0) : null;
  return { cpu: sum('cpu'), mem: sum('mem'), vram: sum('vram'), gpu_util: sum('gpu_util'), gpus: [...new Set(inner.flatMap(r => r.gpus || []))] };
}

// Whether an entry holds a resource: it reserved some, or uses some by jobrun's measurement. A stopping Slurm job
// (ended, its node still releasing it) counts as holding nothing: Slurm counts its allocation free once released.
function holds(entry, key) {
  if (entry.stopping) return false;
  const m = measuredOf(entry);
  return reservedOf(entry, key) > 0 || Boolean(m && (key === 'cpus' ? m.cpu : key === 'mem' ? m.mem : m.vram || m.gpu_util));
}

// What an entry reserved of a resource: Slurm's allocation, or the budget of a jobrun job outside Slurm.
function reservedOf(entry, key) {
  if (entry.slurm) return entry.slurm[key];
  const r = entry.run.reserved;
  return r ? r[key] : null;
}

// An entry's amount of CPU or RAM as text: "used/reserved" for what jobrun measures (only "used" without a budget,
// which the tooltip says), else the allocation.
function amountText(entry, key) {
  if (entry.stopping) return '';
  const fmt = key === 'mem' ? bytes : cores;
  const reserved = reservedOf(entry, key);
  const m = measuredOf(entry);
  const used = m && (key === 'cpus' ? m.cpu : m.mem);
  if (used != null) return reserved != null ? `${fmt(used)}/${fmt(reserved)}` : fmt(used);
  if (entry.run && !entry.slurm) return entry.run.measured ? '?' : 'no data';
  return reserved != null ? fmt(reserved) : '';
}

function gpuText(entry) {
  if (entry.stopping) return '';
  const m = measuredOf(entry);
  const reserved = reservedOf(entry, 'gpus');
  return [reserved ? `${cores(reserved)} GPU` : '', m && m.vram ? `VRAM ${bytes(m.vram)}` : '',
    m && m.gpu_util != null ? `UTL ${Math.round(m.gpu_util)}%` : ''].filter(Boolean).join(' · ');
}

function entryName(entry) {
  return entry.run ? entry.run.name : entry.slurm.name || entry.slurm.slurm_id;
}

function entryTooltip(entry, node) {
  const job = entry.slurm;
  const share = job && job.nodes > 1 ? ` (its share on this node; ${job.nodes} nodes in total)` : '';
  const when = seconds => new Date(seconds * 1000).toLocaleString();
  const slurm = job ? `${job.name} (slurm ${job.slurm_id}) — ${entry.stopping ? 'stopping' : job.state.toLowerCase()}\nuser: ${job.user}\npartition: ${job.partition}\n` +
    `${entry.stopping ? 'had' : 'allocated'}: ${allocText(job)}${share}\ntime limit: ${job.time_limit}` +
    (job.started ? `\nstarted: ${when(job.started)}` : '') +
    (job.ends ? `\n${entry.stopping ? 'ended' : 'ends at the latest'}: ${when(job.ends)}` : '') : '';
  const stopping = entry.stopping ? 'Slurm has ended this job, but the node has not released it yet (COMPLETING). Once released, ' +
    'Slurm no longer counts its allocation as taken. A node that takes long to release a job may need an administrator.' : '';
  const run = entry.run ? jobTooltip(entry.run) : '';
  const inner = entry.inner.length ? `jobrun jobs inside: ${entry.inner.map(r => r.name).join(', ')}` : '';
  const how = entry.mine && (entry.run || entry.inner.length) ? 'Amounts: used/reserved.' : job ? 'Amounts: allocated by Slurm.' : '';
  return [slurm, stopping, run, inner, entry.stopping ? '' : how].filter(Boolean).join('\n\n') || node.name;
}

function entryItem(entry, node, idPrefix) {
  const name = shortName(String(entryName(entry)));
  const item = new vscode.TreeItem(name,
    entry.inner.length ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
  item.id = `${idPrefix}:${entry.key}`;
  item.tooltip = entryTooltip(entry, node);
  item.iconPath = entry.stopping ? new vscode.ThemeIcon(ICONS.stopping[0], new vscode.ThemeColor(ICONS.stopping[1]))
    : entry.run ? runningIcon(entry.run)
      : new vscode.ThemeIcon(entry.mine ? 'account' : 'person', entry.mine ? new vscode.ThemeColor('charts.blue') : undefined);
  if (entry.slurm) {
    item.clusterJob = entry.slurm;
    item.contextValue = 'cluster-job';
  }
  item.entry = entry;
  item.owner = node;
  return item;
}

// ---------------------------------------------------------------- resources view
// One tree of nodes from `jobrun cluster --json` (every Slurm node and this machine: allocations, partitions,
// access, every user's jobs), joined with `jobrun res --json` (what your jobs use against what they reserved, this
// machine's GPUs) on the nodes that run your jobs. The scope (title bar) shows only the nodes with your jobs plus
// this machine, or all nodes. Polled only while the view is visible, every jobboard.resourceSeconds.

class ResourcesProvider {
  constructor(state) {
    this.emitter = new vscode.EventEmitter();
    this.events = new TreeEvents(this.emitter);
    this.stable = new StableRows(element => filteredRows(this, element), this.emitter, () => this.events.fire(true));
    this.onDidChangeTreeData = this.emitter.event;
    this.state = state;
    this.scope = state.get('resourcesScope') === 'mine' ? 'mine' : 'all';
    this.cluster = null;  // jobrun cluster --json
    this.res = null;  // jobrun res --json
    this.data = null;  // the cluster's nodes, each with its `res` node
    this.error = null;
    this.resError = null;
    this.busy = false;
    this.view = null;
    vscode.commands.executeCommand('setContext', 'jobboard.resourcesScope', this.scope);
  }

  visible() {
    return this.view && this.view.visible && (vscode.window.state.focused || config().get('updateWhileUnfocused'));
  }

  setScope(scope) {
    this.scope = scope;
    this.state.update('resourcesScope', scope);
    vscode.commands.executeCommand('setContext', 'jobboard.resourcesScope', scope);
    this.describe();
    this.events.fire(true);
  }

  describe() {
    if (!this.view) return;
    const scope = this.scope === 'all' ? 'all nodes' : 'your nodes';
    this.view.description = this.cluster ? `${scope} · as of ${clock(this.cluster.time)}` : scope;
  }

  async refresh(force = false) {
    if (this.busy || !(force || this.visible())) return false;
    this.busy = true;
    try {
      const [cluster, res] = await Promise.allSettled([jobrun(['cluster', '--json']), jobrun(['res', '--json'])]);
      const parse = result => {
        if (result.status === 'rejected') throw result.reason;
        return JSON.parse(result.value);
      };
      try {
        this.cluster = parse(cluster);
        this.error = null;
      } catch (err) {
        this.error = err.message;
      }
      try {
        this.res = parse(res);
        this.resError = null;
      } catch (err) {
        this.resError = err.message;
      }
      this.join();
    } finally {
      this.busy = false;
    }
    this.describe();
    redrawView(this);
    return true;
  }

  // The cluster's nodes, each with jobrun's measurement of it (`res`); a host that runs your jobs but that Slurm
  // does not list (e.g. another machine sharing the registry) gets a node of its own.
  join() {
    if (!this.cluster) return;
    const measured = new Map(((this.res || {}).nodes || []).map(n => [n.host, n]));
    const nodes = (this.cluster.nodes || []).map(n => ({ ...n, res: measured.get(n.name) || null }));
    const listed = new Set(nodes.map(n => n.name));
    for (const r of measured.values()) {
      if (listed.has(r.host)) continue;
      nodes.push({ name: r.host, partitions: [], state: 'up', available: true, local: r.local, cpus: r.cpus,
        mem: r.mem_total, gpus: r.gpu_count || 0, gpu_types: [...new Set((r.gpus || []).map(g => g.name))],
        cpus_alloc: 0, mem_alloc: 0, gpus_alloc: 0, jobs: [], pending: [], res: r });
    }
    this.data = { ...this.cluster, nodes };
  }

  getTreeItem(element) {
    return this.stable.treeItem(element);
  }

  resolveTreeItem(item, element) {
    return this.stable.hover(item, element);
  }

  getChildren(element) {
    if (!element) this.events.fetched();
    return this.stable.children(element);
  }

  rows(element) {
    if (!element) {
      if (this.error && !this.data) {
        const item = new vscode.TreeItem(`jobrun cluster failed: ${this.error}`);
        item.iconPath = new vscode.ThemeIcon('error');
        item.tooltip = this.error;
        return [item];
      }
      if (!this.data) return [new vscode.TreeItem('Measuring…')];
      const groups = this.groups();
      const notes = [...this.slurmNote(), ...this.problems()];
      if (groups.length === 1 && config().get('resourcesGroupBy') === 'none') return [...notes, ...this.nodeItems(groups[0].nodes)];
      return [...notes, ...groups.map(g => this.groupItem(g))];
    }
    if (element.slurmNote) return element.children;
    if (element.clusterGroup) return this.nodeItems(element.clusterGroup.nodes);
    if (element.clusterNode) return nodeDetails() === 'jobs' ? this.jobItems(element.clusterNode) : this.resourceItems(element.clusterNode);
    if (element.resource) return this.jobItems(element.owner, element.resource);
    if (element.entry) return this.innerItems(element.entry, element.owner, element.id);
    return [];
  }

  // A failed command after an earlier answer: the view keeps the last data and says what is missing.
  problems() {
    const notes = [];
    if (this.error) notes.push(plainItem('res:cluster-error', 'jobrun cluster failed', 'showing its last answer', this.error, 'warning'));
    if (this.resError) notes.push(plainItem('res:res-error', 'jobrun res failed', 'your jobs\' use is not measured', this.resError, 'warning'));
    return notes;
  }

  // Why Slurm shows nothing (no sinfo / squeue here, or they failed) or only part (nodes without jobs), and which
  // commands the view needs; the view then shows this machine only.
  slurmNote() {
    const status = this.data.slurm_status || (this.data.slurm ? 'ok' : 'missing');
    if (status === 'ok') return [];
    // without Slurm, the scope 'your nodes' is all there is: no note needed
    if (status === 'missing' && this.scope === 'mine') return [];
    const message = this.data.slurm_message || '';
    const needed = this.data.slurm_needed || { sinfo: 'nodes, partitions and their allocations', squeue: 'the jobs on each node' };
    const partial = status === 'partial';
    const item = new vscode.TreeItem(
      { missing: 'No Slurm cluster found', error: 'Slurm controller not reachable', partial: 'Slurm answered in part' }[status] || 'Slurm unavailable',
      vscode.TreeItemCollapsibleState.Expanded);
    item.id = 'cluster:slurm-status';
    item.slurmNote = true;
    item.description = partial ? '' : 'showing this machine only';
    item.iconPath = new vscode.ThemeIcon(partial ? 'warning' : 'info', new vscode.ThemeColor(partial ? 'charts.yellow' : 'charts.blue'));
    item.tooltip = `${message}\n\nThe Resources view runs these Slurm commands on this machine (any Slurm client that reaches the controller):\n` +
      Object.entries(needed).map(([command, what]) => `${command}: ${what}`).join('\n');
    item.children = [
      plainItem('cluster:slurm-status:why', message || 'no answer', '', message, partial ? 'warning' : 'error'),
      ...(partial ? [] : Object.entries(needed).map(([command, what]) => plainItem(`cluster:slurm-status:${command}`, command,
        `needed for ${what}`, `\`${command}\` must be on PATH and reach the Slurm controller.`, 'terminal'))),
    ];
    return [item];
  }

  // Which nodes take your jobs: jobrun's verdict per partition, corrected by jobboard.clusterPartitionAccess; a node
  // is usable if one of its partitions is (this machine outside Slurm always is).
  applyAccess() {
    const overrides = config().get('clusterPartitionAccess') || {};
    // jobrun's verdicts that rest on the naming assumption (source "names") count as unknown, i.e. open, when it is off
    const assume = config().get('clusterAssumeAccountPartitions') !== false;
    const byName = new Map((this.data.partitions || []).map(p => [p.name, p]));
    for (const p of byName.values()) {
      const ignored = p.source === 'names' && !assume;
      p.overridden = typeof overrides[p.name] === 'boolean';
      p.usable = p.overridden ? overrides[p.name] : ignored || p.access !== false;
      if (ignored) p.account = null;
    }
    for (const node of this.data.nodes || []) {
      const parts = node.partitions.map(name => byName.get(name)).filter(Boolean);
      node.usable = !parts.length || parts.some(p => p.usable);
      node.useAccounts = [...new Set(parts.filter(p => p.usable && p.account && !p.overridden).map(p => p.account))];
      node.accessParts = parts;
    }
  }

  // A node of yours: this machine, or one that runs or expects a job of yours.
  isMine(node) {
    return node.local || Boolean(node.res && node.res.jobs.length) || (node.jobs || []).some(j => j.mine) ||
      (node.pending || []).some(j => j.mine);
  }

  // The nodes in scope, in sections: this machine's first, then the default partition, then the larger ones.
  groups() {
    this.applyAccess();
    const show = config().get('resourcesShowNoAccess') !== false;
    const nodes = (this.data.nodes || []).filter(n => this.scope === 'mine' ? this.isMine(n) : show || n.usable);
    this.shown = nodes;
    const byName = new Map(nodes.map(n => [n.name, n]));
    const partitions = (this.data.partitions || []).map(p => ({
      key: `p:${p.name}`, label: p.name, partition: p, nodes: p.nodes.map(name => byName.get(name)).filter(Boolean)}));
    const mode = config().get('resourcesGroupBy');
    let groups;
    if (mode === 'none') {
      groups = [{ key: 'all', label: 'All nodes', nodes }];
    } else if (mode === 'gpuType') {
      const model = n => n.gpus ? (n.gpu_types.length ? n.gpu_types.join(' + ') : 'GPU (model unknown)') : 'no GPU';
      groups = [...new Set(nodes.map(model))].sort((a, b) => (a === 'no GPU') - (b === 'no GPU') || a.localeCompare(b, undefined, { numeric: true }))
        .map(label => ({ key: `gpu:${label}`, label, nodes: nodes.filter(n => model(n) === label) }));
    } else if (mode === 'partitions') {
      groups = partitions;
      const alone = nodes.filter(n => !n.partitions.length);
      if (alone.length) groups = [{ key: 'local', label: 'This machine', nodes: alone }, ...groups];
    } else {  // sharedPartitions
      // which partitions count as shared does not depend on the scope
      const all = new Map((this.data.partitions || []).map(p => [p.name, p.nodes.length]));
      const shared = partitions.filter(p => all.get(p.label) > 1);
      const inShared = new Set(shared.flatMap(p => p.nodes.map(n => n.name)));
      const local = nodes.filter(n => n.local && !inShared.has(n.name));
      const other = nodes.filter(n => !n.local && !inShared.has(n.name));
      groups = [{ key: 'local', label: 'This machine', nodes: local }, ...shared,
        { key: 'other', label: 'Other nodes', nodes: other, last: true }];
    }
    const rank = g => [g.nodes.some(n => n.local) ? 0 : 1, g.last ? 1 : 0, g.partition && g.partition.default ? 0 : 1,
      -g.nodes.length];
    const compare = (a, b) => {
      const [ra, rb] = [rank(a), rank(b)];
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return 0;
    };
    const local = n => (n.local ? 0 : 1);
    return groups.filter(g => g.nodes.length).sort(compare)
      .map(g => ({ ...g, nodes: [...g.nodes].sort((a, b) => local(a) - local(b) || a.name.localeCompare(b.name, undefined, { numeric: true })) }));  // node2 before node10
  }

  groupItem(group) {
    // collapsed: the section headers alone already show each partition's load
    const item = new vscode.TreeItem(group.label, vscode.TreeItemCollapsibleState.Collapsed);
    item.id = `cluster:${group.key}`;
    item.clusterGroup = group;
    if (group.nodes.some(n => n.partitions.length)) item.contextValue = 'cluster-group';
    const up = group.nodes.filter(n => n.available);
    const closed = group.nodes.filter(n => !n.usable).length;
    // taken / total over the nodes that are up, like each node's own columns
    const sum = of => up.reduce((total, n) => total + (of(n) || 0), 0);
    const totals = NODE_RESOURCES.map(([key, label, fmt]) => [label, fmt(sum(n => nodeHeld(n, key))), fmt(sum(n => n[key])), sum(n => n[key])])
      .filter(([label, , , total]) => total || label !== 'GPU').map(([label, used, total]) => `${label} ${used}/${total}`);
    const p = group.partition;
    item.description = [`${up.length}/${group.nodes.length} nodes up`, closed ? `${closed} no access` : '', ...totals,
      p && p.default ? 'default' : '', p ? (p.time_limit_s == null ? 'no time limit' : `limit ${duration(p.time_limit_s)}`) : '',
    ].filter(Boolean).join(' · ');
    item.tooltip = `${group.label}: ${group.nodes.length} node${group.nodes.length === 1 ? '' : 's'}${this.scope === 'mine' ? ' with your jobs' : ''}, ${up.length} up` +
      `${closed ? `, ${closed} you cannot use` : ''}.\n` +
      'CPU, RAM and GPU: taken / total over the nodes that are up, including those you cannot use.' +
      (p ? `\nPartition time limit: ${p.time_limit}` : '');
    item.iconPath = new vscode.ThemeIcon(group.key === 'local' ? 'vm' : 'server-environment');
    return item;
  }

  // Columns line up across every node in view, not only within a section, since all sections share the indent.
  nodeItems(nodes) {
    const all = this.shown || nodes;
    const texts = new Map(grid(all.map(n => this.nodeCells(n))).map((text, i) => [all[i].name, text]));
    // the resource columns start in one column; a short summary simply follows the name
    const width = nodeDetails() === 'jobs' ? Math.max(0, ...all.map(n => textWidth(n.name))) : 0;
    return nodes.map(node => {
      const item = this.nodeItem(node);
      item.label = node.name + spaces(width - textWidth(node.name));
      item.description = texts.get(node.name);
      return item;
    });
  }

  // The node row: with resource rows below it (jobboard.resourcesNodeDetails = resources), only the jobs and the
  // state; otherwise also each resource, taken / total with its traffic light.
  nodeCells(node) {
    const all = nodeEntries(node);
    const entries = all.filter(e => !e.stopping);
    const stopping = all.length - entries.length;
    const mine = entries.filter(e => e.mine).length;
    const counts = [entries.length ? `${entries.length} job${entries.length === 1 ? '' : 's'}${mine && mine < entries.length ? ` (${mine} yours)` : ''}` : '',
      stopping ? `${stopping} stopping` : '',
      (node.pending || []).length ? `${node.pending.length} queued` : ''].filter(Boolean).join(' · ');
    const notes = [node.local ? 'this machine' : '', node.usable ? '' : '🔒 no access',
      node.available ? '' : completing(node) ? '⏳ completing' : `⛔ ${node.state}`]
      .filter(Boolean).join(' · ');
    if (nodeDetails() !== 'jobs') return [[notes, counts].filter(Boolean).join(' · ')];
    const f = nodeFractions(node);
    const cells = [];
    for (const [key, label, fmt] of NODE_RESOURCES) {
      if (key === 'gpus' && !node.gpus) {
        cells.push('', '', '', '');
        continue;
      }
      const gpus = key === 'gpus' ? gpuSummary(gpuList(node)) : null;
      const lamp = textLight(!node.available ? 'grey' : gpus ? gpus.state : light(f[key])[1]);
      cells.push(lamp ? `${lamp} ${label}` : label, right(fmt(nodeHeld(node, key))), `/${node[key] != null ? fmt(node[key]) : '?'}`,
        gpus ? [node.gpu_types.join('+'), gpus.text].filter(Boolean).join(' · ') : '');
    }
    // the state first in the last column: in a narrow sidebar the end of a row is cut off
    return [...cells, [notes, counts].filter(Boolean).join(' · ')];
  }

  nodeItem(node) {
    const expandable = nodeEntries(node).length || (node.pending || []).length || nodeDetails() !== 'jobs';
    const item = new vscode.TreeItem(node.name, expandable ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
    item.id = `cluster-node:${node.name}`;
    item.clusterNode = node;
    if (node.partitions.length) item.contextValue = 'cluster-node';
    const f = nodeFractions(node);
    // large: the node's light stands above its resources' small ones
    // a node you cannot use keeps its load color, as a lock instead of a disc
    item.iconPath = node.available ? lightIcon(light(iconFraction(f, config().get('resourcesIcon')))[1], node.usable ? 'large' : 'lock')
      : completing(node) ? new vscode.ThemeIcon(ICONS.stopping[0], new vscode.ThemeColor(ICONS.stopping[1]))
        : node.usable ? new vscode.ThemeIcon('circle-slash', new vscode.ThemeColor('disabledForeground')) : lightIcon('grey', 'lock');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${node.name}**${node.local ? ' (this machine)' : ''} — ${node.state}${node.available ? '' : ', takes no new jobs'}\n\n`);
    if (completing(node)) {
      md.appendMarkdown('*Completing: the node is still releasing a job that ended (Slurm state COMPLETING; such jobs are ' +
        'listed under Stopping). Until it is done it counts as taking no new jobs. A node that stays completing for long ' +
        'may need an administrator.*\n\n');
    }
    if (node.partitions.length) md.appendMarkdown(`partitions: \`${node.partitions.join(', ')}\`  \n`);
    for (const p of node.accessParts || []) {
      const why = p.overridden ? `${p.usable ? 'usable' : 'no access'} (jobboard.clusterPartitionAccess)` : p.why || (p.usable ? 'open' : 'no access');
      md.appendMarkdown(`${p.usable ? '✓' : '🔒'} partition \`${p.name}\`: ${why}  \n`);
    }
    for (const [key, label, fmt] of NODE_RESOURCES) {
      if (key === 'gpus' && !node.gpus) continue;
      const name = key === 'gpus' ? `GPUs (${node.gpu_types.join(', ') || 'model unknown'})` : label;
      const used = this.usedText(node, key);
      const gpus = key === 'gpus' ? gpuSummary(gpuList(node)) : null;
      const lamp = !node.available ? '' : textLight(gpus ? gpus.state : light(f[key])[1]);
      md.appendMarkdown(`${lamp ? `${lamp} ` : ''}${name}: taken \`${fmt(nodeHeld(node, key))}\` of \`${node[key] != null ? fmt(node[key]) : '?'}\`` +
        ` · allocated \`${fmt(node[`${key}_alloc`] || 0)}\`${gpus ? (gpus.text ? ` · ${gpus.text}` : '') : used ? ` · ${used}` : ''}  \n`);
      if (key === 'gpus' && gpuList(node).length > 1) {
        for (const gpu of gpuList(node)) {
          md.appendMarkdown(`&nbsp;&nbsp;${textLight(gpu.state)} GPU${gpu.index != null ? ` ${gpu.index}` : ''}: ${gpuDescription(gpu)}  \n`);
        }
      }
    }
    if (node.load != null) md.appendMarkdown(`load average (slurmd, minutes old): \`${node.load}\`  \n`);
    md.appendMarkdown(`\n${lightRule()} ${node.gpus ? `${gpuRule()} ` : ''}` + (node.res
      ? 'Taken: each of your jobs counts the larger of what it uses and what it reserved; everything else the larger of ' +
        'what other users\' Slurm jobs hold and what it uses.' +
        (node.res.coarse ? ' CPU and RAM use come from slurmd (load average, free memory) and lag by minutes; when your jobs ' +
          'on the node measurably use more, their sum counts instead.' : '')
      : 'Taken: what Slurm allocated.'));
    item.tooltip = md;
    return item;
  }

  // What a node uses of a resource as text, where it is known: jobrun's measurement, else this machine's use.
  usedText(node, key) {
    const fmt = key === 'mem' ? bytes : cores;
    if (node.res && key !== 'gpus') {
      const value = key === 'cpus' ? node.res.cpu : node.res.mem;
      const fromJobs = key === 'cpus' ? node.res.cpu_from_jobs : node.res.mem_from_jobs;
      return value != null ? `used ${fmt(value)}${node.res.coarse ? fromJobs ? ' (your jobs on it)' : ' (slurmd, minutes old)' : ''}` : '';
    }
    return node.used && node.used[key] != null ? `used ${fmt(node.used[key])}` : '';
  }

  // jobboard.resourcesNodeDetails = resources: CPU, RAM, GPU (taken / total, with the jobs that hold it), each
  // measured GPU, then the queue.
  resourceItems(node) {
    const id = `cluster-node:${node.name}`;
    const f = nodeFractions(node);
    const entries = nodeEntries(node);
    const items = [];
    const res = node.res || {};
    for (const [key, label, fmt, unit] of NODE_RESOURCES) {
      if (key === 'gpus' && !node.gpus) continue;
      const holders = entries.filter(e => holds(e, key));
      const other = key !== 'gpus' && res.other;
      const used = this.usedText(node, key);
      const alloc = fmt(node[`${key}_alloc`] || 0);
      // GPUs: one light (the freest GPU), the bar and text from their VRAM and utilization, not from the count taken
      const gpus = key === 'gpus' ? gpuSummary(gpuList(node)) : null;
      const shown = gpus ? gpus.text : used;
      const item = resourceItem(`${id}:${key}`, gpus ? (node.gpus > 1 ? 'GPUs' : 'GPU') : label, gpus ? gpus.fraction : f[key],
        [`${fmt(nodeHeld(node, key))}/${node[key] != null ? fmt(node[key]) : '?'}${unit}`, gpus ? node.gpu_types.join('+') : '',
          gpus ? shown : '', `allocated ${alloc}`, gpus ? '' : used].filter(Boolean).join(' · '),
        `${label}: ${fmt(nodeHeld(node, key))} of ${node[key] != null ? fmt(node[key]) : '?'}${unit} taken; ${alloc} allocated by Slurm` +
        `${shown ? `, ${shown}` : ''}.\n` + (key === 'cpus' ? 'CPUs are hardware threads, as Slurm counts them.\n' : '') +
        'Expand for the jobs that hold it; yours show used/reserved.\n' +
        (gpus ? `${gpuRule()} With several GPUs the light is that of the freest.` : lightRule()),
        lightIcon(!node.available ? 'grey' : gpus ? GPU_LIGHTS[gpus.state][1] : light(f[key])[1], 'small'));
      if (holders.length || other || (node.used && !node.res)) item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
      item.owner = node;
      item.resource = key;
      items.push(item);
    }
    for (const [i, gpu] of (gpuList(node).length > 1 ? gpuList(node) : []).entries()) {
      // the bar: the larger of utilization and VRAM in use, where measured
      const fraction = gpu.measured || gpu.state === 'free' ? gpuUse(gpu) : null;
      const label = gpu.index != null ? `GPU ${gpu.index}` : 'GPU';
      const item = resourceItem(`${id}:gpu-entry${i}`, label, fraction, gpuDescription(gpu),
        `${label}${gpu.model ? ` (${gpu.model})` : ''}: ${gpuDescription(gpu)}\n${gpuRule()}` +
        (gpu.index == null && gpu.state !== 'free' ? '\nSlurm does not say which index a job holds.' : ''),
        lightIcon(node.available ? GPU_LIGHTS[gpu.state][1] : 'grey', 'small'));
      if (node.res && gpu.index != null && gpu.measured && gpu.state !== 'free') {  // the jobs on it, from jobrun res
        item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        item.resource = `gpu${gpu.index}`;
      }
      item.owner = node;
      items.push(item);
    }
    const stopping = entries.filter(e => e.stopping);
    if (stopping.length) {
      const item = new vscode.TreeItem('Stopping', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `${id}:stopping`;
      item.owner = node;
      item.resource = 'stopping';
      item.tooltip = 'Slurm jobs that ended but that the node has not released yet (COMPLETING). They hold nothing that Slurm counts.';
      item.iconPath = new vscode.ThemeIcon(ICONS.stopping[0], new vscode.ThemeColor(ICONS.stopping[1]));
      item.description = `${stopping.length} job${stopping.length === 1 ? '' : 's'}`;
      items.push(item);
    }
    if ((node.pending || []).length) {
      const item = new vscode.TreeItem('Queued', vscode.TreeItemCollapsibleState.Collapsed);
      item.id = `${id}:queued`;
      item.owner = node;
      item.resource = 'queued';
      item.tooltip = 'Queued jobs the scheduler plans to start on this node, with its estimated start.';
      item.iconPath = new vscode.ThemeIcon('clock', new vscode.ThemeColor('charts.yellow'));
      item.description = `${node.pending.length} job${node.pending.length === 1 ? '' : 's'}`;
      return [...alignLabels(items.filter(i => i.resource !== 'stopping')), ...items.filter(i => i.resource === 'stopping'), item];  // the bars of CPU, RAM and GPU start in one column
    }
    return [...alignLabels(items.filter(i => i.resource !== 'stopping')), ...items.filter(i => i.resource === 'stopping')];
  }

  // Jobs on a node, aligned in columns: running ones ending first, then jobrun's jobs outside Slurm, then queued ones
  // starting first. resource: only the jobs holding that resource, with their amount of it (a row of
  // jobboard.resourcesNodeDetails = resources), 'gpuN' those on that GPU, or 'queued'; none: all of it.
  jobItems(node, resource = null) {
    const id = `cluster-node:${node.name}:${resource || 'all'}`;
    const gpuIndex = resource && resource.startsWith('gpu') && resource !== 'gpus' ? Number(resource.slice(3)) : null;
    let entries = resource === 'queued' ? [] : nodeEntries(node);
    if (resource === 'stopping') entries = entries.filter(e => e.stopping);
    else if (gpuIndex != null) entries = entries.filter(e => (measuredOf(e) || {}).gpus && measuredOf(e).gpus.includes(gpuIndex));
    else if (resource) entries = entries.filter(e => holds(e, resource));
    const queued = resource && resource !== 'queued' ? [] : [...(node.pending || [])]
      .sort((a, b) => (a.expected_start || Infinity) - (b.expected_start || Infinity));
    const items = [], rows = [];
    const share = (e, key) => {
      // one resource: a bar of used against reserved for what jobrun measures, else the allocation
      const fmt = key === 'mem' ? bytes : cores;
      const m = measuredOf(e);
      const reserved = reservedOf(e, key);
      const used = m && (key === 'cpus' ? m.cpu : m.mem);
      const unit = key === 'cpus' ? ' CPUs' : '';
      if (used != null) return [reserved ? bar(used / reserved, 6) : '', `${fmt(used)}${reserved != null ? ` / ${fmt(reserved)}${unit}` : ' · no budget'}`];
      return ['', reserved != null ? `${fmt(reserved)}${unit} allocated` : amountText(e, key)];
    };
    for (const e of entries) {
      items.push(entryItem(e, node, id));
      const user = e.mine ? 'you' : e.slurm.user;
      const since = e.stopping && e.slurm.ends ? `since ${clock(e.slurm.ends)}` : '';
      if (resource === 'stopping') rows.push([user, ['stopping', since].filter(Boolean).join(' ')]);
      else if (e.stopping) rows.push([user, '', '', '', '', '', 'stopping', since]);
      else if (gpuIndex != null || resource === 'gpus') rows.push([user, gpuText(e)]);
      else if (resource) rows.push([user, ...share(e, resource)]);
      else {
        rows.push([user, right(amountText(e, 'cpus')), 'CPU', right(amountText(e, 'mem')), 'RAM', gpuText(e),
          e.slurm ? `limit ${limitText(e.slurm.time_limit_s)}` : '', e.slurm && e.slurm.ends ? `ends ${clock(e.slurm.ends)}` : '']);
      }
    }
    for (const job of queued) {
      const name = shortName(job.name || job.slurm_id);
      const item = new vscode.TreeItem(name);
      item.id = `${id}:queued:${job.slurm_id}`;
      const share = job.nodes > 1 ? ` (its share on this node; ${job.nodes} nodes in total)` : '';
      item.tooltip = `${job.name} (slurm ${job.slurm_id}) — queued, planned for this node\nuser: ${job.user}\npartition: ${job.partition}\n` +
        `requested: ${allocText(job)}${share}\ntime limit: ${job.time_limit}` +
        (job.expected_start ? `\nexpected start: ${new Date(job.expected_start * 1000).toLocaleString()} (Slurm's estimate)` : '') +
        (job.reason ? `\nwhy queued: ${job.reason}` : '');
      item.iconPath = new vscode.ThemeIcon('clock', new vscode.ThemeColor(job.mine ? 'charts.blue' : 'charts.yellow'));
      item.clusterJob = job;
      item.contextValue = 'cluster-job';
      items.push(item);
      const when = [job.expected_start ? `start ~${clock(job.expected_start)}` : 'queued', job.reason ? `(${job.reason})` : ''];
      const owner = job.mine ? 'you' : job.user;
      rows.push(resource === 'queued' ? [owner, allocText(job), `limit ${limitText(job.time_limit_s)}`, ...when]
        : [owner, right(cores(job.cpus)), 'CPU', right(bytes(job.mem)), 'RAM', job.gpus ? `${cores(job.gpus)} GPU` : '',
          `limit ${limitText(job.time_limit_s)}`, when.filter(Boolean).join(' ')]);
    }
    // what runs outside jobrun on a node it measures (other users, others' Slurm jobs, the system), else this
    // machine's use as a whole
    const other = node.res && node.res.other;
    if (other && !['queued', 'stopping', 'gpus'].includes(resource)) {
      const vram = other.vram != null ? `VRAM ${bytes(other.vram)}` : '';
      items.push(plainItem(`${id}:other`, 'other processes', '',
        'Everything not started through jobrun: other users, Slurm jobs of others, the system.', 'person'));
      rows.push(gpuIndex != null ? ['', vram]
        : resource ? ['', '', `${(resource === 'mem' ? bytes : cores)(resource === 'mem' ? other.mem : other.cpu)} used`]
        : ['', right(cores(other.cpu)), 'CPU', right(bytes(other.mem)), 'RAM', vram, '', '']);
    } else if (!node.res && node.used && resource && ['cpus', 'mem', 'gpus'].includes(resource)) {
      const fmt = resource === 'mem' ? bytes : cores;
      items.push(plainItem(`${id}:used`, 'in use now', '', 'Measured on this machine: all processes, also those outside Slurm.', 'pulse'));
      rows.push(['', '', `${fmt(node.used[resource])} used`]);
    }
    grid(rows, resource ? ['', '  ', ' '] : ['', '  ', ' ', '  ']).forEach((text, i) => { items[i].description = text; });
    return alignLabels(items);
  }

  // The jobrun jobs inside a Slurm allocation, each with its used/reserved.
  innerItems(entry, node, parentId) {
    const items = [], rows = [];
    for (const run of entry.inner) {
      const inner = { key: `run:${run.id}`, slurm: null, run, inner: [], mine: true };
      items.push(entryItem(inner, node, parentId));
      rows.push(['you', right(amountText(inner, 'cpus')), 'CPU', right(amountText(inner, 'mem')), 'RAM', gpuText(inner)]);
    }
    grid(rows, ['', '  ', ' ', '  ']).forEach((text, i) => { items[i].description = text; });
    return alignLabels(items);
  }
}

// ---------------------------------------------------------------- srun / sbatch templates
// Right-click a node, a group or a job in the Resources view: an srun command or an sbatch header that asks for it, with
// placeholder resources (a node or group) or the job's own (a job). Partitions you cannot use are left out; the
// account is the one the partition needs (jobrun's access verdict or jobboard.clusterPartitionAccess).

const PLACEHOLDER = { cpus: 4, mem: 16 * 2 ** 30, gpus: 1, time: '4:00:00' };

// Slurm's --mem wants a whole number with a unit
function slurmMem(value) {
  const mib = Math.ceil(value / 2 ** 20);
  return mib % 1024 === 0 ? `${mib / 1024}G` : `${mib}M`;
}

// What a request needs for some nodes: the partitions to submit to (usable first; one account for all) and the
// largest free amounts on one of them, for the comments.
function slurmTarget(partitionsByName, nodes) {
  const parts = [...new Set(nodes.flatMap(n => n.partitions))].map(name => partitionsByName.get(name)).filter(Boolean);
  const usable = parts.filter(p => p.usable);
  const account = p => (p.usable && !p.overridden && p.account) || null;
  // one --account for the whole request: the partitions that need the same account as the default partition, or
  // the first usable one
  const first = usable.find(p => p.default) || usable[0];
  const chosen = first ? usable.filter(p => account(p) === account(first)) : parts;
  const names = new Set(chosen.map(p => p.name));
  const up = nodes.filter(n => n.available && n.partitions.some(name => names.has(name)));
  const free = key => up.length ? Math.max(...up.map(n => Math.max(0, (n[key] || 0) - held(n, key)))) : 0;
  const limits = chosen.map(p => p.time_limit_s).filter(v => v != null);
  return {
    partitions: chosen.map(p => p.name), account: first ? account(first) : null, usable: Boolean(first),
    skipped: usable.filter(p => !names.has(p.name)).map(p => p.name),
    gpus: up.some(n => n.gpus), free: { cpus: free('cpus'), mem: free('mem'), gpus: free('gpus') },
    limit: limits.length ? Math.min(...limits) : null,
  };
}

// [flag, value, comment] rows; a null value leaves the flag out
function slurmOptions(provider, item) {
  const data = provider.data || {};
  provider.applyAccess();
  const byName = new Map((data.partitions || []).map(p => [p.name, p]));
  const notes = [];
  if (item.clusterJob) {
    const job = item.clusterJob;
    const p = byName.get(job.partition);
    return { what: `job ${job.slurm_id}`, notes, options: [
      ['job-name', job.name, `copied from slurm job ${job.slurm_id} (${job.user})`],
      ['partition', job.partition, ''],
      // the account your own submission needs there, as for a node, not the job's (it may be its owner's)
      ['account', p && p.usable && !p.overridden && p.account ? p.account : null, 'the partition needs it'],
      ['nodes', job.nodes > 1 ? job.nodes : null, ''],
      ['cpus-per-task', cores(job.cpus), job.nodes > 1 ? 'per node' : ''],
      ['mem', slurmMem(job.mem), job.nodes > 1 ? 'per node' : ''],
      ['gres', job.gpus ? `gpu:${cores(job.gpus)}` : null, job.nodes > 1 ? 'per node' : ''],
      ['time', job.time_limit && job.time_limit !== 'UNLIMITED' ? job.time_limit : null,
        p && p.time_limit_s != null ? `partition limit ${p.time_limit}` : ''],
    ] };
  }
  const node = item.clusterNode;
  const group = item.clusterGroup;
  const nodes = node ? [node] : group.nodes.filter(n => n.partitions.length);
  const target = slurmTarget(byName, nodes);
  if (!target.usable) notes.push(`you have no access to ${node ? node.name : group.label} (Resources view)`);
  if (target.skipped.length) notes.push(`also possible with another account: ${target.skipped.join(', ')}`);
  // a GPU-model group asks for that model
  const model = group && group.key.startsWith('gpu:') && nodes.every(n => n.gpu_types.length === 1) ? nodes[0].gpu_types[0] : null;
  const where = node ? 'free on the node' : 'most free on one node';
  return { what: node ? node.name : group.label, notes, options: [
    ['job-name', 'my-job', ''],
    ['partition', target.partitions.join(','), target.partitions.length > 1 ? 'Slurm picks the first that can start it' : ''],
    ['account', target.account, 'the partition needs it'],
    ['nodelist', node ? node.name : null, ''],
    ['cpus-per-task', PLACEHOLDER.cpus, `${where}: ${cores(target.free.cpus)}`],
    ['mem', slurmMem(PLACEHOLDER.mem), `${where}: ${bytes(target.free.mem)}`],
    ['gres', target.gpus ? `gpu:${model ? `${model}:` : ''}${PLACEHOLDER.gpus}` : null, `${where}: ${cores(target.free.gpus)}`],
    ['time', PLACEHOLDER.time, target.limit != null ? `limit ${duration(target.limit)}` : 'no limit'],
  ] };
}

function slurmText(provider, item, kind) {
  const { what, notes, options } = slurmOptions(provider, item);
  // srun goes through the shell; sbatch reads its #SBATCH lines itself and takes double quotes only
  const quote = kind === 'srun'
    ? value => /[\s'"$`\\]/.test(String(value)) ? `'${String(value).replace(/'/g, `'\\''`)}'` : String(value)
    : value => /\s/.test(String(value)) ? `"${String(value).replace(/"/g, '')}"` : String(value);
  const set = options.filter(([, value]) => value != null && value !== '').map(([flag, value, comment]) => [flag, quote(value), comment]);
  if (kind === 'srun') {
    return [...notes.map(n => `# ${n}`), `srun ${set.map(([flag, value]) => `--${flag}=${value}`).join(' ')} --pty bash`].join('\n');
  }
  const width = Math.max(...set.map(([flag, value]) => `#SBATCH --${flag}=${value}`.length));
  return ['#!/bin/bash', ...notes.map(n => `# ${n}`),
    ...set.map(([flag, value, comment]) => {
      const line = `#SBATCH --${flag}=${value}`;
      return comment ? `${line}${' '.repeat(width - line.length)}  # ${comment}` : line;
    }),
    '#SBATCH --output=%x-%j.out', '', `# ${item.clusterJob ? 'the job\'s command' : 'your command'}`, ''].join('\n');
}

async function copySlurm(provider, item, kind) {
  if (!item || !provider.data) return;
  const text = slurmText(provider, item, kind);
  await vscode.env.clipboard.writeText(text);
  const { what } = slurmOptions(provider, item);
  vscode.window.setStatusBarMessage(`$(clippy) ${kind === 'srun' ? 'srun command' : 'sbatch header'} for ${what} copied`, 4000);
}

// The palette button: what a node's light shows, and the lights' colors, in one list.
async function pickLights() {
  const icon = config().get('resourcesIcon');
  const scheme = config().get('lightColors');
  const textMode = config().get('resourcesTextLights');
  const section = label => ({ label, kind: vscode.QuickPickItemKind.Separator });
  const items = [
    section("A node's light shows"),
    ...Object.entries(NODE_ICONS).map(([value, label]) => ({ label, value, key: 'resourcesIcon',
      description: value === icon ? '(current)' : '' })),
    section('Colors (the shape shows the state: ○ free, ◒ partly taken, ● full)'),
    ...Object.entries(LIGHT_SCHEMES).map(([value, [label, colors]]) => ({ label, value, key: 'lightColors',
      description: `${colors}${value === scheme ? ' (current)' : ''}` })),
    section('Lights in text (node rows, tooltips)'),
    ...Object.entries(TEXT_LIGHT_MODES).map(([value, [label, example]]) => ({ label, value, key: 'resourcesTextLights',
      description: `${example}${value === textMode ? ' (current)' : ''}` })),
  ];
  const picked = await vscode.window.showQuickPick(items, { title: 'Lights in the Resources view' });
  if (!picked) return;
  await config().update(picked.key, picked.value, vscode.ConfigurationTarget.Global);
  if (picked.value === 'custom') vscode.commands.executeCommand('workbench.action.openSettings', 'jobboard.lightCustomColors');
}

async function pickSetting(key, options, title) {
  const current = config().get(key);
  const picked = await vscode.window.showQuickPick(Object.entries(options).map(([value, label]) => ({
    label, value, description: value === current ? '(current)' : ''})), { title });
  if (picked) await config().update(key, picked.value, vscode.ConfigurationTarget.Global);
}

async function openLog(job) {
  if (!job.log || !fs.existsSync(job.log)) {
    vscode.window.showWarningMessage(`No log file for "${job.name}"${job.log ? `: ${job.log}` : ''}`);
    return;
  }
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(job.log));
  const editor = await vscode.window.showTextDocument(document, { preview: true });
  const end = document.lineAt(document.lineCount - 1).range.end;
  editor.selection = new vscode.Selection(end, end);
  editor.revealRange(new vscode.Range(end, end));
}

// What the extension cannot do itself: put `jobrun` on PATH outside VS Code and install the skill for agents other
// than Copilot. Say once which command does that.
function offerSetup(context) {
  const [command, prefix] = jobrunCommand();
  if (!prefix.length || context.globalState.get('setupNoticeShown')) return;  // a jobrun CLI is installed already
  context.globalState.update('setupNoticeShown', true);
  vscode.window.showInformationMessage(
    'Job Board is ready, and `jobrun` works in VS Code terminals. To use it in other shells and to teach your coding ' +
    `agents (Claude Code, Codex, Cursor, ...), run: ${command} ${prefix.join(' ')} setup`,
    'Run Setup', 'Run Demo Jobs').then(choice => {
    if (choice === 'Run Setup') vscode.commands.executeCommand('jobboard.setup');
    if (choice === 'Run Demo Jobs') vscode.commands.executeCommand('jobboard.demo');
  });
}

function activate(context) {
  extensionPath = context.extensionPath;
  lightRoot = path.join((context.globalStorageUri || {}).fsPath || path.join(os.tmpdir(), 'jobboard'), 'lights');
  for (const file of [['bundle', 'bin', 'jobrun'], ['bundle', 'jobrun.py']]) {
    try { fs.chmodSync(path.join(extensionPath, ...file), 0o755); } catch (err) { /* not bundled (development) */ }
  }
  // the bundled `jobrun` in VS Code's terminals; appended, so an installed jobrun takes precedence
  context.environmentVariableCollection.description = 'Adds the jobrun command bundled with Job Board';
  context.environmentVariableCollection.append('PATH', path.delimiter + path.join(extensionPath, 'bundle', 'bin'));
  const provider = new JobsProvider(context.globalState);
  const view = vscode.window.createTreeView('jobboard.jobs', { treeDataProvider: provider, showCollapseAll: true });
  provider.view = view;
  const toggled = (element, open) => {
    const entry = element.group || element.job;
    if (!entry || !entry.id) return;
    if (open) expandedRows.add(entry.id); else expandedRows.delete(entry.id);
    if (config().get('progressRow') !== false) provider.render(true);
  };
  context.subscriptions.push(view.onDidExpandElement(e => toggled(e.element, true)),
    view.onDidCollapseElement(e => toggled(e.element, false)));
  const run = (args, message) => jobrun(args)
    .then(out => { if (message) vscode.window.setStatusBarMessage(message || out.trim(), 4000); })
    .catch(err => vscode.window.showErrorMessage(`jobrun ${args[0]}: ${err.message}`))
    .finally(() => provider.refresh(true));

  const resources = new ResourcesProvider(context.globalState);
  const resourceView = vscode.window.createTreeView('jobboard.resources', { treeDataProvider: resources, showCollapseAll: true });
  resources.view = resourceView;
  resources.describe();

  const poller = new Poller(provider, 'refreshSeconds');
  const resourcePoller = new Poller(resources, 'resourceSeconds');
  const schedule = () => {
    poller.start();
    resourcePoller.start();
  };
  schedule();
  syncSharedSettings().finally(() => provider.refresh());
  resources.refresh();
  offerSetup(context);

  context.subscriptions.push(
    view, resourceView, provider.statusBar,
    poller, resourcePoller,
    resourceView.onDidChangeVisibility(event => { if (event.visible) resources.refresh(true); }),
    vscode.commands.registerCommand('jobboard.refreshResources', () => resources.refresh(true)),
    vscode.commands.registerCommand('jobboard.showAllNodes', () => resources.setScope('all')),
    vscode.commands.registerCommand('jobboard.showMyNodes', () => resources.setScope('mine')),
    ...['filterResources', 'refilterResources'].map(name => vscode.commands.registerCommand(`jobboard.${name}`,
      () => editFilter(resources, 'jobboard.resourcesFiltered', 'Filter Resources'))),
    vscode.commands.registerCommand('jobboard.clearResourcesFilter', () => setFilter(resources, 'jobboard.resourcesFiltered', '')),
    vscode.commands.registerCommand('jobboard.resourcesGroupBy', () => pickSetting('resourcesGroupBy', NODE_GROUPINGS, 'Group nodes by')),
    vscode.commands.registerCommand('jobboard.resourcesNodeDetails', () => pickSetting('resourcesNodeDetails', NODE_DETAILS, 'Expanding a node shows')),
    vscode.commands.registerCommand('jobboard.copySrun', item => copySlurm(resources, item, 'srun')),
    vscode.commands.registerCommand('jobboard.copySbatch', item => copySlurm(resources, item, 'sbatch')),
    vscode.commands.registerCommand('jobboard.resourcesIcon', pickLights),
    vscode.workspace.onDidChangeConfiguration(async event => {
      if (!event.affectsConfiguration('jobboard')) return;
      schedule();
      if (Object.keys(SHARED_SETTINGS).some(key => event.affectsConfiguration(`jobboard.${key}`))) await syncSharedSettings(event);
      provider.refresh(true);
      const redraw = ['resourcesNodeDetails', 'resourcesIcon', 'resourcesGroupBy', 'resourcesShowNoAccess', 'lightColors', 'lightCustomColors', 'resourcesTextLights',
        'clusterPartitionAccess', 'clusterAssumeAccountPartitions'];
      if (redraw.some(key => event.affectsConfiguration(`jobboard.${key}`))) resources.events.fire(true);  // regroup and recolor, no new query
      else resources.refresh();
    }),
    view.onDidChangeVisibility(event => { if (event.visible) provider.refresh(true); }),
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused && provider.stale) provider.refresh(true);
      if (state.focused) resources.refresh();
    }),
    vscode.commands.registerCommand('jobboard.refresh', () => provider.refresh(true)),
    vscode.commands.registerCommand('jobboard.refreshInterval', () => pickInterval(poller, 'Refresh the job list', [2, 5, 10, 30, 60, 300])),
    vscode.commands.registerCommand('jobboard.resourcesRefreshInterval',
      () => pickInterval(resourcePoller, 'Refresh the Resources view', [5, 10, 15, 30, 60, 300])),
    vscode.commands.registerCommand('jobboard.moveToFinished', item => item && item.job && provider.moveToFinished([item.job.id])),
    vscode.commands.registerCommand('jobboard.moveGroupToFinished', item => {
      const owner = item && (item.group ? `group:${item.group.name}` : item.job ? `pool:${item.job.id}` : null);
      if (owner) provider.moveToFinished(provider.movable().filter(job => provider.runningOwner(job) === owner).map(job => job.id));
    }),
    vscode.commands.registerCommand('jobboard.trackSlurm', item => item && item.slurmJob
      && run(['track', '--slurm', item.slurmJob.slurm_id], `Tracking ${item.slurmJob.name || item.slurmJob.slurm_id}`)),
    vscode.commands.registerCommand('jobboard.hideUntracked', item => item && item.slurmJob
      && run(['untracked', '--hide', item.slurmJob.slurm_id], `Hid ${item.slurmJob.name || item.slurmJob.slurm_id}`)),
    vscode.commands.registerCommand('jobboard.moveAllToFinished', () => provider.moveToFinished(provider.movable().map(job => job.id))),
    vscode.commands.registerCommand('jobboard.demo', () => run(['demo'], 'Started the demo jobs')),
    vscode.commands.registerCommand('jobboard.setup', () => {
      // the wizard asks questions, so it runs in a terminal; the bundled copy also installs the command itself
      const [command, prefix] = jobrunCommand();
      const quote = arg => `'${arg.replace(/'/g, `'\\''`)}'`;
      const terminal = vscode.window.createTerminal({ name: 'jobrun setup' });
      terminal.sendText([command, ...prefix, 'setup'].map(quote).join(' '));
      terminal.show();
    }),
    vscode.commands.registerCommand('jobboard.openLog', item => openLog(item.job)),
    vscode.commands.registerCommand('jobboard.tailLog', item => {
      if (!item.job.log) return vscode.window.showWarningMessage(`No log file for "${item.job.name}"`);
      const terminal = vscode.window.createTerminal({ name: `log: ${item.job.name}` });
      terminal.sendText(`tail -n 200 -F '${item.job.log.replace(/'/g, `'\\''`)}'`);
      terminal.show();
    }),
    vscode.commands.registerCommand('jobboard.openFolder', item => {
      if (item.job.cwd) vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(item.job.cwd));
    }),
    vscode.commands.registerCommand('jobboard.copyCommand', item => copyToClipboard(provider, item.job.cmd || '', 'command', item.rowId)),
    vscode.commands.registerCommand('jobboard.copyDetails', item =>
      copyToClipboard(provider, detailsText(item.job, provider.jobs), `details of ${item.job.name}`)),
    vscode.commands.registerCommand('jobboard.copyId', item => copyToClipboard(provider, item.job.id, `job id ${item.job.id}`, item.rowId)),
    vscode.commands.registerCommand('jobboard.copyPid', item => {
      const [what, id] = item.job.pid ? ['pid', item.job.pid] : ['Slurm job id', item.job.slurm_id];
      if (id) copyToClipboard(provider, String(id), `${what} ${id}`, item.rowId);
    }),
    vscode.commands.registerCommand('jobboard.stopGroup', async item => {
      const running = item.group.members.filter(job => ACTIVE.has(job.status)).length;
      const choice = await vscode.window.showWarningMessage(
        `Stop ${running} running job${running === 1 ? '' : 's'} of group "${item.group.name}"?`, { modal: true }, 'Stop', 'Kill now');
      if (choice) run(['stop', '--group', item.group.name, ...(choice === 'Kill now' ? ['--force'] : [])], `Stopped ${item.group.name}`);
    }),
    vscode.commands.registerCommand('jobboard.removeGroup', item => {
      // a running group's finished part: only its jobs
      if (item.group.part) {
        const ids = new Set(item.group.members.map(job => job.id));
        provider.drop(job => ids.has(job.id));
        return run(['rm', ...ids]);
      }
      provider.drop(job => job.group === item.group.name && !ACTIVE.has(job.status));
      return run(['rm', '--group', item.group.name]);
    }),
    vscode.commands.registerCommand('jobboard.stop', async item => {
      const running = provider.jobs.filter(job => job.pool === item.job.id && ACTIVE.has(job.status)).length;
      const what = item.job.kind === 'pool' ? `pool "${item.job.name}" with its ${running} running worker${running === 1 ? '' : 's'}`
        : `"${item.job.name}" (${item.job.slurm_id ? `slurm ${item.job.slurm_id}` : `pid ${item.job.pid}`})`;
      const choice = await vscode.window.showWarningMessage(`Stop ${what}?`, { modal: true }, 'Stop', 'Kill now');
      if (choice) run(['stop', item.job.id, ...(choice === 'Kill now' ? ['--force'] : [])], `Stopped ${item.job.name}`);
    }),
    // For entries that are active only on the board, e.g. when Slurm no longer reports how a job ended.
    vscode.commands.registerCommand('jobboard.close', async item => {
      const { group, job } = item;
      const jobs = provider.jobs.filter(other => other.kind !== 'pool' && ACTIVE.has(other.status) && (group
        ? other.group === group.name || provider.jobs.some(pool => pool.id === other.pool && pool.group === group.name)
        : other.id === job.id || other.pool === job.id));
      if (!jobs.length) return;
      const live = jobs.filter(other => other.status !== 'unknown').length;
      const detail = (live ? `${live === jobs.length ? '' : `${live} of ${jobs.length} jobs: `}jobrun still sees ${live === 1 ? 'it' : 'them'} as active. ` : '')
        + 'This only changes the list: nothing is stopped. If the real outcome becomes known, it is shown instead.';
      const choice = await vscode.window.showWarningMessage(`Move "${(group || job).name}" to Finished?`, { modal: true, detail }, 'Move to Finished');
      if (!choice) return;
      const owned = jobs.filter(other => provider.runningOwner(other)).map(other => other.id);
      await run(['close', ...jobs.map(other => other.id)], `Moved ${(group || job).name} to Finished`);
      if (owned.length && job) provider.moveToFinished(owned);
    }),
    vscode.commands.registerCommand('jobboard.reopen', item => {
      const ids = provider.jobs.filter(job => job.closed && job.kind !== 'pool' && (job.id === item.job.id || job.pool === item.job.id)).map(job => job.id);
      provider.unmove(ids);
      return run(['close', '--undo', ...ids], `Moved ${item.job.name} back`);
    }),
    vscode.commands.registerCommand('jobboard.remove', async item => {
      if (item.job.closed && item.job.closed !== 'unknown') {
        const choice = await vscode.window.showWarningMessage(`"${item.job.name}" may still run. Remove it from the list anyway?`,
          { modal: true, detail: 'It is not stopped, but the log that jobrun writes for it is deleted.' }, 'Remove');
        if (!choice) return;
        provider.drop(job => job.id === item.job.id || job.pool === item.job.id);
        return run(['rm', '--force', item.job.id]);
      }
      provider.drop(job => job.id === item.job.id || (job.pool === item.job.id && !ACTIVE.has(job.status)));
      return run(['rm', item.job.id]);
    }),
    vscode.commands.registerCommand('jobboard.clean', async () => {
      const choice = await vscode.window.showWarningMessage('Remove all finished jobs from the list? Logs written by jobrun are deleted; logs it only read are kept.',
        { modal: true }, 'Remove');
      if (!choice) return;
      provider.drop(job => !ACTIVE.has(job.status));
      run(['clean', '--days', '0'], 'Cleared finished jobs');
    }),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
