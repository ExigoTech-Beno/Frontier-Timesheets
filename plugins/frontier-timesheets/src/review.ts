import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getSessionsForRange, CopilotSession } from './sessions.js';
import { classifySession } from './classifier.js';

const NO_ACTIVITY_CAP_HOURS = 1;   // Copilot sessions only expose start/end, so cap the span
// Automated tooling folders that are never work
const IGNORED_PROJECTS = [/canvas-catalog-probe/i];
const MERGE_GAP_MS      = 30 * 60_000;
const STORE_DIR         = path.join(os.homedir(), '.frontier-timesheets');
const STORE_FILE        = path.join(STORE_DIR, 'decisions.json');

export interface Decision {
  billable: boolean;
  project:  string;
  hours:    number;
  decidedAt: string;
}

interface Store {
  decisions: Record<string, Decision>;       // keyed by block id
  projectDefaults: Record<string, boolean>;  // learned: project -> billable
}

export interface Block {
  id:        string;
  date:      string;
  project:   string;
  category:  string;
  sources:   string[];
  titles:    string[];
  start:     string;
  end:       string;
  estHours:  number;
  suggest:   'billable' | 'non-billable' | 'ask';
  reason:    string;
  sessionCount: number;
  prompts:   number;
  models:    string[];
  tokens:    { input: number; output: number; cacheRead: number; cacheWrite: number };
  decision?: Decision;
}

function loadStore(): Store {
  try { return JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8')) as Store; }
  catch { return { decisions: {}, projectDefaults: {} }; }
}

function saveStore(s: Store): void {
  fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE_FILE, JSON.stringify(s, null, 2));
}

const round025 = (h: number) => Math.max(0.25, Math.round(h * 4) / 4);
const localDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function reviewDay(date: string): Block[] {
  const store = loadStore();
  const dayStart = new Date(`${date}T00:00:00`).getTime();
  const dayEnd   = dayStart + 86_400_000;

  const clipped = getSessionsForRange(date, date)
    .map(s => ({
      s,
      from: Math.max(new Date(s.started).getTime(), dayStart),
      to:   Math.min(new Date(s.ended).getTime(),   dayEnd),
    }))
    .filter(x => x.to >= x.from)
    // Sessions with event timestamps count only on days they were active; start/end-only
    // sessions (Copilot) count on the day they were created, never spread across days
    .filter(x => x.s.activeByDay ? (x.s.activeByDay[date] ?? 0) > 0 : localDate(new Date(x.s.started).getTime()) === date)
    .filter(x => !IGNORED_PROJECTS.some(r => r.test(x.s.project)))
    .map(x => ({ ...x, p: classifySession(x.s.project, x.s.title) }))
    .sort((a, b) => a.from - b.from);

  // Merge sessions on the same classified project that are close together
  const groups: typeof clipped[] = [];
  for (const item of clipped) {
    const g = [...groups].reverse().find(
      grp => grp[0].p.name === item.p.name && item.from - Math.max(...grp.map(x => x.to)) <= MERGE_GAP_MS,
    );
    if (g) g.push(item); else groups.push([item]);
  }

  return groups.map(g => {
    const p     = g[0].p;
    const from  = Math.min(...g.map(x => x.from));
    const to    = Math.max(...g.map(x => x.to));
    const hours = round025(g.reduce((sum, x) => {
      const h = x.s.activeByDay
        ? (x.s.activeByDay[date] ?? 0) / 3_600_000
        : Math.min((x.to - x.from) / 3_600_000, NO_ACTIVITY_CAP_HOURS);
      return sum + h;
    }, 0));
    const id    = `${date}|${p.name}|${new Date(from).toISOString()}`;
    const learned = store.projectDefaults[p.name];

    let suggest: Block['suggest'];
    let reason: string;
    if (learned !== undefined) {
      suggest = learned ? 'billable' : 'non-billable';
      reason  = `you previously marked "${p.name}" as ${suggest}`;
    } else if (p.internal) {
      suggest = 'non-billable';
      reason  = 'internal work (marketing/offer/tooling)';
    } else if (p.category === 'project') {
      suggest = 'billable';
      reason  = 'matches a named client/engagement project';
    } else if (p.category === 'other' || p.name === 'Research / Other') {
      suggest = 'ask';
      reason  = 'could not be classified';
    } else {
      suggest = 'non-billable';
      reason  = `classified as ${p.category}`;
    }

    return {
      id, date,
      project:  p.name,
      category: p.category,
      sources:  [...new Set(g.map(x => x.s.model === 'copilot-cli' ? 'copilot' : 'claude'))],
      titles:   [...new Set(g.map(x => x.s.title))].slice(0, 5),
      start:    new Date(from).toISOString(),
      end:      new Date(to).toISOString(),
      estHours: hours,
      suggest, reason,
      sessionCount: g.length,
      prompts: g.reduce((n, x) => n + (x.s.promptsByDay?.[date] ?? 0), 0),
      models:  [...new Set(g.flatMap(x => x.s.modelsByDay?.[date] ?? []))],
      tokens:  g.reduce((t, x) => {
        const u = x.s.tokensByDay?.[date];
        if (u) { t.input += u.input; t.output += u.output; t.cacheRead += u.cacheRead; t.cacheWrite += u.cacheWrite; }
        return t;
      }, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      decision: store.decisions[id],
    };
  });
}

export function recordDecision(id: string, billable: boolean, project?: string, hours?: number): Decision {
  const store = loadStore();
  const [, blockProject] = id.split('|');
  const d: Decision = {
    billable,
    project: project ?? blockProject,
    hours:   hours ?? 0,
    decidedAt: new Date().toISOString(),
  };
  store.decisions[id] = d;
  store.projectDefaults[blockProject] = billable;
  saveStore(store);
  return d;
}

export function formatReview(date: string, blocks: Block[]): string {
  if (!blocks.length) return `No AI/CLI session activity found for ${date}.`;
  const t = (iso: string) => new Date(iso).toTimeString().slice(0, 5);
  const lines = blocks.map((b, i) => {
    const status = b.decision
      ? `✅ decided: ${b.decision.billable ? 'billable' : 'non-billable'} → ${b.decision.project} (${b.decision.hours || b.estHours}h)`
      : `❓ suggest: ${b.suggest} (${b.reason})`;
    return `${i + 1}. ${b.project} — ${t(b.start)}–${t(b.end)}, ~${b.estHours}h [${b.sources.join('+')}]\n` +
           `   ${b.titles.join(' | ').slice(0, 160)}\n   ${status}\n   id: ${b.id}`;
  });
  const total = blocks.reduce((s, b) => s + b.estHours, 0);
  return `📋 Day review ${date} — ${blocks.length} blocks, ~${total}h estimated (session spans include idle time; confirm hours)\n\n` +
         lines.join('\n\n');
}
