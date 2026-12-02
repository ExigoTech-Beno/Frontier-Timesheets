// Month-end review: builds a report + email draft from local session data, drafts it in Outlook
// (desktop COM) and posts a Teams Workflows webhook when done. Output stays outside the repo.
// Usage: node scripts/month-end.mjs [--month YYYY-MM] [--force] [--no-outlook] [--no-teams]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };

const FIRST_MONTH = '2026-12';
const LAST_MONTH = '2027-05';
const RECIPIENT = process.env.REPORT_RECIPIENT || 'vivek.trivedi@exigotech.com.au';
const USER_NAME = process.env.REPORT_USER_NAME || 'Ben Opit';
const OUT_DIR = process.env.REPORT_OUT_DIR || path.join(os.homedir(), 'Documents', 'Frontier-Timesheets-Reports');
const pad = (n) => String(n).padStart(2, '0');

function resolveMonth() {
  const m = opt('--month');
  if (m) return m;
  // The cron fires on days 28-31; only proceed on the real last day of the month.
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (tomorrow.getMonth() === now.getMonth() && !flag('--force')) {
    console.log('Not the last day of the month - nothing to do.');
    process.exit(0);
  }
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
}

const month = resolveMonth();
if (!flag('--force') && (month < FIRST_MONTH || month > LAST_MONTH)) {
  console.log(`${month} is outside the scheduled window ${FIRST_MONTH}..${LAST_MONTH}. Use --force to override.`);
  process.exit(0);
}

const review = await import(pathToFileURL(path.join(here, '..', 'dist', 'review.js')).href);
const [y, mo] = month.split('-').map(Number);
const daysInMonth = new Date(y, mo, 0).getDate();
const monthName = new Date(y, mo - 1, 1).toLocaleString('en-AU', { month: 'long', year: 'numeric' });

const blocks = [];
for (let d = 1; d <= daysInMonth; d++) blocks.push(...review.reviewDay(`${month}-${pad(d)}`));

const sum = (a) => a.reduce((s, x) => s + x, 0);
const total = sum(blocks.map((b) => b.estHours));
const byTreat = { billable: 0, 'non-billable': 0, ask: 0 };
blocks.forEach((b) => (byTreat[b.suggest] += b.estHours));
const byProject = {};
const byDay = {};
blocks.forEach((b) => {
  byProject[b.project] = (byProject[b.project] || 0) + b.estHours;
  byDay[b.date] = (byDay[b.date] || 0) + b.estHours;
});
const projects = Object.entries(byProject).sort((a, b) => b[1] - a[1]);
const activeDays = Object.keys(byDay).length;
const h = (n) => n.toFixed(2);

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const maxDay = Math.max(1, ...Object.values(byDay));
const dayBars = Array.from({ length: daysInMonth }, (_, i) => {
  const date = `${month}-${pad(i + 1)}`;
  const dow = new Date(y, mo - 1, i + 1).getDay();
  const v = byDay[date] || 0;
  return `<div style="display:inline-block;width:22px;text-align:center;vertical-align:bottom;${dow % 6 === 0 ? 'background:#1e293b;' : ''}"><div title="${date}: ${h(v)}h" style="height:${(v / maxDay) * 120}px;background:#4c48e3"></div><small>${i + 1}</small></div>`;
}).join('');

const html = `<!doctype html><meta charset="utf-8"><title>${monthName} review</title>
<body style="font-family:Segoe UI,Arial;background:#0f172a;color:#e2e8f0;max-width:980px;margin:24px auto;padding:0 16px">
<h1>${esc(USER_NAME)} - ${monthName} review</h1>
<p><b>${h(total)}h</b> AI-assisted across <b>${activeDays}</b> active days. Suggested: ${h(byTreat.billable)}h billable, ${h(byTreat['non-billable'])}h internal, ${h(byTreat.ask)}h needs a decision. <i>Estimates from session activity, not time tracking; billable status is a suggestion until confirmed.</i></p>
<h2>Hours per day (weekends shaded)</h2><div>${dayBars}</div>
<h2>By project</h2><table cellpadding="6">${projects.map(([p, v]) => `<tr><td>${esc(p)}</td><td>${h(v)}h</td><td style="width:300px"><div style="background:#4c48e3;height:10px;width:${(v / projects[0][1]) * 100}%"></div></td></tr>`).join('')}</table>
<h2>Blocks</h2><table cellpadding="5" style="font-size:13px"><tr><th>Date</th><th>Project</th><th>Hours</th><th>Suggest</th><th>Sessions</th><th>Prompts</th><th>Source</th></tr>${blocks.map((b) => `<tr><td>${b.date}</td><td>${esc(b.project)}</td><td>${h(b.estHours)}</td><td>${b.suggest}</td><td>${b.sessionCount}</td><td>${b.prompts}</td><td>${esc(b.sources.join(', '))}</td></tr>`).join('')}</table>
<p><small>Contains customer names - internal use only. Generated ${new Date().toISOString()}.</small></p></body>`;

fs.mkdirSync(OUT_DIR, { recursive: true });
const base = path.join(OUT_DIR, `${month}-Month-Review`);
const htmlPath = `${base}-Auto.html`;
fs.writeFileSync(htmlPath, html);

const email = `Hi Vivek,

Attached is my ${monthName} review, generated from my AI-session activity, git history and project classification.

Headlines
- ${h(total)}h AI-assisted across ${activeDays} active days
- Suggested split: ${h(byTreat.billable)}h billable, ${h(byTreat['non-billable'])}h internal, ${h(byTreat.ask)}h still to classify
- Top projects: ${projects.slice(0, 5).map(([p, v]) => `${p} ${h(v)}h`).join('; ')}

Caveats
- Hours are estimates (idle gaps over 15 minutes excluded), not time tracking.
- Billable status is a suggestion until I confirm it.
- The attachment names customers, so please keep it internal.

Regards,
${USER_NAME}
`;
const emailPath = `${base}-Email.txt`;
fs.writeFileSync(emailPath, email);

let outlookStatus = 'skipped';
if (!flag('--no-outlook')) {
  const ps = `
$ol = New-Object -ComObject Outlook.Application
$m = $ol.CreateItem(0)
$m.To = $env:MAIL_TO
$m.Subject = $env:MAIL_SUBJECT
$m.Body = Get-Content -Raw -LiteralPath $env:MAIL_BODY_FILE
$null = $m.Attachments.Add($env:MAIL_ATTACH)
$m.Save()
`;
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', ps], {
      env: { ...process.env, MAIL_TO: RECIPIENT, MAIL_SUBJECT: `${monthName} review - ${USER_NAME}`, MAIL_BODY_FILE: emailPath, MAIL_ATTACH: htmlPath },
      stdio: 'pipe',
    });
    outlookStatus = 'saved to Outlook Drafts';
  } catch {
    // New Outlook has no COM; an X-Unsent .eml opens as an editable draft with the attachment.
    const emlPath = `${base}-Draft.eml`;
    const b64 = fs.readFileSync(htmlPath).toString('base64').replace(/.{1,76}/g, '$&\r\n');
    const bodyB64 = Buffer.from(email, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
    const bnd = `=_frontier_${Date.now()}`;
    fs.writeFileSync(emlPath, [
      'X-Unsent: 1', `To: ${RECIPIENT}`, `Subject: ${monthName} review - ${USER_NAME}`, 'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${bnd}"`, '',
      `--${bnd}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', bodyB64,
      `--${bnd}`, `Content-Type: text/html; name="${path.basename(htmlPath)}"`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${path.basename(htmlPath)}"`, '', b64, `--${bnd}--`, '',
    ].join('\r\n'));
    outlookStatus = `draft file ready: ${emlPath} (open it, review, send)`;
  }
}

let teamsStatus = 'skipped';
const hookFile = path.join(os.homedir(), '.frontier-timesheets', 'teams-webhook.txt');
const hook = process.env.TEAMS_WEBHOOK_URL || (fs.existsSync(hookFile) ? fs.readFileSync(hookFile, 'utf8').trim() : '');
if (!flag('--no-teams') && hook) {
  const card = {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
        body: [
          { type: 'TextBlock', weight: 'Bolder', size: 'Medium', text: `${monthName} review is ready` },
          { type: 'TextBlock', wrap: true, text: `${h(total)}h across ${activeDays} days. Email draft: ${outlookStatus}. Review billable suggestions, then send to Vivek.` },
        ],
      },
    }],
  };
  try {
    const r = await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(card) });
    teamsStatus = r.ok ? 'posted' : `FAILED HTTP ${r.status}`;
  } catch (e) { teamsStatus = `FAILED (${e.message})`; }
} else if (!hook) teamsStatus = 'no webhook configured';

console.log(JSON.stringify({ month, hours: +h(total), activeDays, report: htmlPath, email: emailPath, outlook: outlookStatus, teams: teamsStatus }, null, 2));
