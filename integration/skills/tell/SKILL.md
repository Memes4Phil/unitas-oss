---
name: tell
description: Send a teammate a heads-up through the Unitas team brain - something they need to know or do because of work in this session (a migration number they must change, a branch that now conflicts, a decision that affects their area). Their agent shows it with their next message or session. Use whenever you notice that another person has to act on something.
argument-hint: "<brain ID> <what they need to know or do, and why>"
---

# Unitas tell

Send one heads-up to one teammate. The Unitas brief gives your person's name, brain ID and the brain clone path. If there is no Unitas brief in this conversation yet, run `node "<brain clone>/tools/unitas.mjs" brief` first; the clone's path is `dir` in `~/.unitas/setup.json` (or `TEAM_BRAIN_DIR`). Brain IDs are the file names in `brain/people/`.

What to send: $ARGUMENTS (Claude Code fills in `$ARGUMENTS`; if you read it literally, go by what your person asked.)

## Write it well

- **One concrete thing**, in one or two sentences, under 500 characters: what they need to know or do, why, and where to look. Example: "Erin's PR #14 adds the V2 and V3 migrations: rename V2__payments.sql on feature/payments to V4__payments.sql before you open your PR."
- Point to the PR, branch, file or brain topic instead of repeating detail.
- Only what **that person** has to act on. News for everyone belongs in the brain (the record skill), not in a heads-up.
- Never secrets, passwords, login codes, raw client or customer data (order IDs, customer comments). The text is scanned and refused if it holds any.
- Check `brain/inbox/<id>.md` first: if the same heads-up is already open, don't send it twice.

## Send it

```
node "<brain clone>/tools/unitas.mjs" tell <id> "<text>"
```

It goes straight to `main` (no review), so it arrives at once. If the team set up the Discord feed, it is posted there too. If the command says GitHub refused the push, stop and tell your person what it says.

Tell your person: who got it, its id (H-NNNN), and the text.

## Closing heads-ups

The recipient's agent closes it once it's handled: `node "<brain clone>/tools/unitas.mjs" done H-NNNN`. A heads-up that turned out wrong or unnecessary can be closed by the sender: `done H-NNNN --for <id>`, and tell the person why.
