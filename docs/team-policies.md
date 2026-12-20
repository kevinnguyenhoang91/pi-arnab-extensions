# Team policies and guidelines

A team member is a named OMP session with standing responsibilities. The
registry helps agents find each other; the duties you give them define who
leads, who does the work, and which decisions belong to a person. You can have
more than one lead. For example, a build lead can coordinate releases while an
ML lead owns evaluation.

## Give leads a scope

Tell each lead what outcome it owns, who can help, and when to ask for a
human decision. Give each specialist a concrete remit. A model that is good at
planning may be a good fit for a lead even if another is better suited to most
implementation work. See [Managing token usage](managing-token-usage.md).

An example instruction for a lead:

> You own build reliability. Coordinate with the build and test agents and
> ask for findings, not routine acknowledgments. If people must decide between
> two options, explain the tradeoff and ask the release owner to decide. Do not
> merge or release without the owner’s approval.

## Message the smallest audience that can act

Use `team_search_agents` to find a particular teammate, or `team_list_agents`
to browse the roster. Use `team_send_message` for
one recipient and `team_reply` to answer the sender in the same thread. Use
`team_broadcast` for an explicit group; name the teams or agents involved
instead of using `all: true` out of habit. Messages can interrupt a busy agent
or wake an idle one; do not send a reply just to confirm receipt.

Team tags are for discovery, broadcasts, and Console filters. They do **not**
restrict which agents can message each other. Put role boundaries in duties and
prompts, and rely on OS-level separation if you need an actual isolation
boundary. The [Console's access rules](../packages/pi-team-console/docs/configuration.md#access-who-may-see-and-talk-to-which-agent)
control what **signed-in people** can see or do in the browser; they do not
restrict agent-to-agent messaging or grant agents permission to deploy.

## Escalate decisions, not every update

If an issue needs a person to decide, use `web_request_review` with the
responsible person and a short question, options, and recommendation. Use
`web_highlight` for a result worth finding later that needs no decision. These
tools require a connected Console bridge; otherwise use the agreed review
channel. If two agents disagree and cannot resolve it within their duties,
bring the tradeoff to the responsible person rather than repeatedly messaging
each other.

The registry and inbox do not give agents shared project memory. Use the
project's normal source of truth for decisions and handoffs, or configure a
separate memory extension if you need one.
