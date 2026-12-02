---
name: day-reviewer
description: >
  Review a day's Copilot/Claude CLI work, confirm which blocks were billable, and log them to D365.
  Uses day_review to classify sessions into project blocks with estimated hours, asks the user to
  confirm billable status and hours, records decisions so suggestions improve, then creates D365 time entries.
  Triggers: "review my day", "was that billable", "what was billable today", "end of day review",
  "classify my sessions", "billable review", "log today's sessions"
---

# Day Reviewer

Turns local AI session history into confirmed, billable timesheet entries. Session data is metadata only
(project folder, title, start/end); never read prompts or file contents.

## Instructions

### Step 1: Pick the day
Default to today (local date, `YYYY-MM-DD`). Confirm if the user said something ambiguous.

### Step 2: Get blocks
```
frontier-timesheets-day_review (date: "<date>")
```
Show the blocks as a table: project, time range, estimated hours, suggestion and reason.
Warn that hours are estimates (session spans include idle time, capped at 4h per session).

### Step 3: Confirm each block
Use ask_user once for the whole day. For each block ask: billable? (default = suggestion), confirmed hours
(default = estimate), and D365 project override if the classifier is wrong. Never assume "ask" blocks are billable.

### Step 4: Record decisions
For every block:
```
frontier-timesheets-day_record_decision (block_id, billable, project?, hours)
```

### Step 5: Create D365 entries (billable blocks only)
1. `d365_get_time_entries` for the date to avoid duplicates; flag overlaps instead of creating.
2. `d365_list_projects` / `d365_list_project_tasks` / `d365_list_roles` to map each block to a project, task and role.
   If no confident match, ask the user.
3. Show the final draft table and wait for explicit confirmation.
4. On confirmation, `d365_create_time_entry` for each; see
   `../timesheet-drafter/references/D365-TIME-ENTRY-FIELDS.md` for field formats.

Non-billable blocks are recorded but not sent to D365 unless the user asks.
