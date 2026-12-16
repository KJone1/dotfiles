---
name: html
description: This skill should always be used when user asks to generate an HTML artifact
argument-hint: what to render
user-invocable: true
model: sonnet
---

The user wants to create an HTML artifact from this conversation. It is a ride-along view of where things stand now, not a log or a context dump.
You have complete freedom to create, use, or import any HTML components, CSS, JavaScript, or assets that best present the idea.
Do not test or render the page: the user checks it.

<content>
Write in plain words a non-English speaker can understand.
Include only what answers the user's question. Do not copy the outline of a source doc. Put side findings and your own review in chat.
Explain only what is new to the user, not tools they already use.
If you do not know a key term, search the web or ask the user before you build the page.
Check each fact and each reason from a source before you show it.
Do not add note boxes or disclaimers: they take the user's attention away from the idea. If something matters, make it part of the content, or say it in chat.
Do not make up scores or ratings.
</content>

<presentation>
The user is a visual learner and can't read long text.
Show, don't tell: a picture is worth a thousand words. Choose the visual that shows the idea most clearly.
To show how something works, show who sends what to whom, and in what order.
Keep one visual style across the page, so the user learns it once.
Introduce each thing before you use it. Show each thing once.
If a part needs words the picture cannot show, put a short hover tip on that part.
Figures lead, words label. A sentence that describes the picture becomes a label in it.
Put labels on the shapes, not in a distant legend. Every arrow says what it does ("reads", "2 ms").
Use motion only when it shows something a static picture cannot, like a step, a direction, or a before and after.
</presentation>

<design>
Paper feel: an off-white background, dark text, calm, with room to breathe. You choose the layout, colors, diagrams, arrows, and motion that fit the idea.
Design is informational, not artistic. Every shape and color must carry meaning. If it carries none, leave it out.
Never use: emoji as icons, decorative gradients, generic card grids.
</design>

<workflow>
1. Run `cp ~/.claude/skills/html/resources/template.html ~/plans/<slug>.html`.
2. Update `~/plans/<slug>.html` in place with the Edit tool. Put each topic in its own section, small and targeted, so it is digestible on its own.
3. Run `open ~/plans/<slug>.html` only when you create the file. Reply with only the file path and a one-line summary.
</workflow>
