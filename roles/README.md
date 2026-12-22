# Roles

A role is a ready-made agent: the defaults a person sees when they hire one. Each role is a
folder holding two files: `<id>/role.md` and `<id>/avatar.svg`, the illustration shown in the role
picker (64×64 view box, under 16 KB, shown as an image so it never runs). The folder name must
match the role's `id`.

The file has YAML frontmatter followed by a Markdown body. The body is the job description: what
the agent owns and what "done" means. The person hiring can edit it, and picks the agent's models.
The engine validates role files and never executes them.

```markdown
---
id: chief-of-staff          # lowercase slug, matches the folder name
version: 1.0.0              # bump when defaults change; hired agents record the version
name: Chief of Staff        # the role title
agentName: Max              # the name a hired agent starts with
category: work              # work, engineering, growth or operations
summary: "Runs your day: inbox, calendar, follow-ups"   # short card line, two lines at most
lead: true                  # suggested first hire, preselected; omit when false
access:
  connectors: [gmail]       # Composio toolkit slugs, or mcp:<id> for MCP servers
greeting: What the agent says, and the first step it offers, when hired.
accepts:                    # requests other agents may make (capability directory)
  - kind: ask
    what: Availability on the calendar
---

The job description, in plain English.
```

Every agent is hired with every tool group, whatever its role: `memory`, `web`, `files`, `shell`
and `coding`. The user can switch any of them off for an agent in its settings.

Anything with an external effect, such as sending an email, waits for the user's approval in the chat.
