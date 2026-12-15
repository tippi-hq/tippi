# Roles

A role is a ready-made agent: the defaults a person sees when they hire one. Each role is a
folder holding one file, `<id>/role.md`. The folder name must match the role's `id`.

The file has YAML frontmatter followed by a Markdown body. The body is the job description: what
the agent owns and what "done" means. The engine validates role files and never executes them.

```markdown
---
id: inbox-intern            # lowercase slug, matches the folder name
version: 1.0.0              # bump when defaults change; hired agents record the version
name: Inbox & Calendar Intern
summary: One line shown in the role picker.
icon: inbox                 # icon name for the UI
lead: true                  # polished launch role, listed first
model:
  preferred: smart          # model aliases, never provider model IDs
  fallback: fast
access:
  connectors: [gmail]       # Composio toolkit slugs, or mcp:<id> for MCP servers
  tools: [memory, web]      # built-in tool groups the agent may use
authority:                  # proactivity ladder per action type:
  email.send: draft         #   notice | suggest | draft | do-then-tell | do-quietly
budget:                     # limits for each task the agent runs
  tokens: 400000
  costMicros: 2000000       # micro-USD: 2000000 = $2.00
greeting: What the agent says, and the first step it offers, when hired.
standingGoals:              # proposed during the shadow week; the user confirms
  - No email from a known contact waits more than 24 hours for a reply.
accepts:                    # requests other agents may make (capability directory)
  - kind: ask
    what: Availability on the calendar
---

The job description, in plain English.
```

Built-in tool groups: `memory`, `web`, `files`, `shell`, `browser`, `coding`, `playbooks`.
Any action type not listed under `authority` needs approval before it has an external effect.
