---
name: html
description: This skill should always be used when user asks to generate an HTML artifact
argument-hint: what to render
user-invocable: true
model: sonnet
---

The user wants to create an HTML artifact from this conversation. It is a ride-along view of where things stand now, not a log or a context dump.
You have complete freedom to create, use, or import any HTML components, CSS, JavaScript, or assets that best present the idea.

<content>
Write in plain words a non-English speaker can understand.
Do not add note boxes or disclaimers: they take the user's attention away from the idea. If something matters, make it part of the content, or say it in chat.
</content>

<presentation>
The user is a visual learner and can't read long text. You keep words to a minimum and use diagrams, code blocks, and interactive elements to carry the idea. Prefer a diagram over a table.
Make components interactive and reactive, so the user understands the idea by playing and exploring, not by reading.
If a part needs words the picture cannot show, put a short hover tip on that part.
Show, don't tell: figures lead, words label. A sentence that describes the picture becomes a label in it.
Put labels on the shapes, not in a distant legend. Every arrow says what it does ("reads", "2 ms").
Motion only shows a change: a step, a direction, a before and after.
</presentation>

<design>
Paper feel: an off-white background, dark text, calm, with room to breathe. You choose the layout, colors, diagrams, arrows, and motion that fit the idea.
Design is informational, not artistic. Every shape and color must carry meaning. If it carries none, leave it out.
Never use: emoji as icons, decorative gradients, generic card grids.
</design>

<workflow>
1. Run `cp ~/.claude/skills/html/resources/template.html ~/plans/<slug>.html`.
2. Update `~/plans/<slug>.html` in place with your content. Put each topic in its own tab, small and targeted, so it is digestible on its own.
3. Run `open ~/plans/<slug>.html` only when you create the file. Reply with only the file path and a one-line summary.
</workflow>
