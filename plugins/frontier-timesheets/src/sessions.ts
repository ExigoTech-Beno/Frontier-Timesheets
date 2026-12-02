import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface TokenUsage { input: number; output: number; cacheRead: number; cacheWrite: number; }

export interface CopilotSession {
  project:   string;
  title:     string;
  model:     string;
  started:   string; // ISO 8601
  ended:     string; // ISO 8601
  turns:     number;
  gitBranch: string;
  activeMs?: number; // time between consecutive events, gaps >15 min excluded (Claude only)
  activeByDay?: Record<string, number>; // same, split by local date (YYYY-MM-DD)
  tokensByDay?: Record<string, TokenUsage>;
  modelsByDay?: Record<string, string[]>;
  promptsByDay?: Record<string, number>;
}

function usageByDay(entries: Entry[]): Pick<CopilotSession, 'tokensByDay' | 'modelsByDay' | 'promptsByDay'> {
  const tokensByDay: Record<string, TokenUsage> = {};
  const modelsByDay: Record<string, string[]> = {};
  const promptsByDay: Record<string, number> = {};
  const seen = new Set<string>();

  for (const e of entries) {
    if (!e.timestamp) continue;
    const day = localDay(new Date(e.timestamp).getTime());
    if (e.type === 'user' && !e.isMeta) promptsByDay[day] = (promptsByDay[day] ?? 0) + 1;
    if (e.type !== 'assistant') continue;

    const u = e.message?.usage as Record<string, number> | undefined;
    const mid = e.message?.id ?? e.requestId;
    if (!u || (mid && seen.has(mid))) continue; // streamed chunks repeat the same message id
    if (mid) seen.add(mid);

    const t = (tokensByDay[day] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    t.input      += u.input_tokens ?? 0;
    t.output     += u.output_tokens ?? 0;
    t.cacheRead  += u.cache_read_input_tokens ?? 0;
    t.cacheWrite += u.cache_creation_input_tokens ?? 0;
    const model = e.message?.model;
    if (model && !model.startsWith('<')) {
      const list = (modelsByDay[day] ??= []);
      if (!list.includes(model)) list.push(model);
    }
  }
  return { tokensByDay, modelsByDay, promptsByDay };
}

const ACTIVE_GAP_MS = 15 * 60_000;

function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function activeByDayOf(timestamps: number[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 1; i < timestamps.length; i++) {
    const gap = timestamps[i] - timestamps[i - 1];
    if (gap <= ACTIVE_GAP_MS) {
      const k = localDay(timestamps[i]);
      out[k] = (out[k] ?? 0) + gap;
    }
  }
  return out;
}

function activeMsOf(timestamps: number[]): number {
  return Object.values(activeByDayOf(timestamps)).reduce((a, b) => a + b, 0);
}

interface Entry {
  type?:      string;
  timestamp?: string;
  isMeta?:    boolean;
  sessionId?: string;
  gitBranch?: string;
  aiTitle?:   string;
  message?: {
    id?:      string;
    model?:   string;
    content?: unknown;
    usage?:   unknown;
  };
  requestId?: string;
}

function parseJsonl(filePath: string): Entry[] {
  try {
    return fs.readFileSync(filePath, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .flatMap(line => { try { return [JSON.parse(line) as Entry]; } catch { return []; } });
  } catch {
    return [];
  }
}

function firstPrompt(entries: Entry[]): string {
  for (const e of entries) {
    if (e.type !== 'user' || e.isMeta) continue;
    const c = e.message?.content;
    if (typeof c === 'string' && c.trim().length > 10 && !c.startsWith('<')) {
      return c.trim().slice(0, 100);
    }
    if (Array.isArray(c)) {
      const t = (c as Array<{ type?: string; text?: string }>).find(b => b.type === 'text')?.text ?? '';
      if (t.trim().length > 10) return t.trim().slice(0, 100);
    }
  }
  return '';
}

// Copilot CLI: metadata only (workspace.yaml) — never reads prompts or file contents.
function getCopilotSessions(startMs: number, endMs: number): CopilotSession[] {
  const root = path.join(os.homedir(), '.copilot', 'session-state');
  if (!fs.existsSync(root)) return [];
  const out: CopilotSession[] = [];

  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const yamlPath = path.join(root, dir.name, 'workspace.yaml');
    if (!fs.existsSync(yamlPath)) continue;

    const kv: Record<string, string> = {};
    for (const line of fs.readFileSync(yamlPath, 'utf-8').split(/\r?\n/)) {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m) kv[m[1]] = m[2].trim();
    }
    if (!kv.created_at || !kv.updated_at) continue;
    const s = new Date(kv.created_at).getTime();
    const e = new Date(kv.updated_at).getTime();
    if (e < startMs || s > endMs) continue;

    const cwd = (kv.cwd ?? '').replace(/^\\\\\?\\/, '');
    out.push({
      project:   path.basename(cwd) || cwd || '(unknown)',
      title:     kv.summary || kv.name || '(copilot cli session)',
      model:     'copilot-cli',
      started:   kv.created_at,
      ended:     kv.updated_at,
      turns:     0,
      gitBranch: '',
    });
  }
  return out;
}

export function getSessionsForRange(startDate: string, endDate: string): CopilotSession[] {
  const startMs0 = new Date(startDate).getTime();
  const endMs0   = new Date(endDate).getTime() + 86_400_000;
  const copilot  = getCopilotSessions(startMs0, endMs0);

  const claudeDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(claudeDir)) return copilot.sort((a, b) => a.started.localeCompare(b.started));

  const startMs = new Date(startDate).getTime();
  const endMs   = new Date(endDate).getTime() + 86_400_000;

  const sessions: CopilotSession[] = [...copilot];

  for (const dir of fs.readdirSync(claudeDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;

    const projectName = dir.name
      .replace(/^C--Projects-/, '')
      .replace(/^C--Users-[^-]+-/, '~/')
      .replace(/-/g, ' ');

    const projPath = path.join(claudeDir, dir.name);

    for (const file of fs.readdirSync(projPath).filter(f => f.endsWith('.jsonl'))) {
      const entries = parseJsonl(path.join(projPath, file));
      if (!entries.length) continue;

      const timed = entries
        .filter(e => e.timestamp)
        .sort((a, b) => (a.timestamp ?? '').localeCompare(b.timestamp ?? ''));

      if (!timed.length) continue;

      const firstTs = new Date(timed[0].timestamp!).getTime();
      const lastTs  = new Date(timed[timed.length - 1].timestamp!).getTime();

      // Session must overlap with the requested date window
      if (lastTs < startMs || firstTs > endMs) continue;

      const aiTitle = entries.find(e => e.type === 'ai-title' && e.aiTitle)?.aiTitle ?? '';
      const title   = aiTitle || firstPrompt(entries) || '(no title)';
      const model   = entries.find(e => e.type === 'assistant' && e.message?.model)?.message?.model ?? '';
      const branch  = entries.find(e => e.gitBranch)?.gitBranch ?? '';
      const turns   = entries.filter(e => e.type === 'user' && !e.isMeta).length;

      sessions.push({
        project:   projectName,
        title,
        model,
        started:   timed[0].timestamp!,
        ended:     timed[timed.length - 1].timestamp!,
        turns,
        gitBranch: branch,
        activeMs:  activeMsOf(timed.map(e => new Date(e.timestamp!).getTime())),
        activeByDay: activeByDayOf(timed.map(e => new Date(e.timestamp!).getTime())),
        ...usageByDay(entries),
      });
    }
  }

  return sessions.sort((a, b) => a.started.localeCompare(b.started));
}
