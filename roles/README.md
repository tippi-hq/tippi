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
greeting: What the agent says, and the first step it offers, when hired.
accepts:                    # requests other agents may make (capability directory)
  - kind: ask
    what: Availability on the calendar
---

The job description, in plain English.
```

Built-in tool groups: `memory`, `web`, `files`, `shell`, `browser`, `coding`.
Anything with an external effect, such as sending an email, waits for the user's approval in the chat.
