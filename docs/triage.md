# Failure triage

When a message is dead-lettered or a partner's connection is failing, staff see a likely cause, what
it rests on and what to do next. It is only a suggestion: nothing in `api/src/triage` replays,
discards or changes a message, an order or a connection. Staff act with the buttons they already have.

## How a cause is found

1. **Rules** (`classify.ts`). In order: messages Daloy writes itself, the HTTP status Daloy saw, a
   documented partner code, then the partner's own wording. The same failure always gets the same
   answer, with a confidence. No AI is involved.
2. **Runbooks** (`api/runbooks`, one per cause). The cause's own comes first, then others found with
   Postgres full-text search. A file is named after its cause and starts with a `# Title`.
3. **Past incidents**. Staff record what a failure really was, with an optional note. Once a dead letter
   is resolved, its cause is offered when the same or a similar failure comes up. If the rules do
   not recognise a failure that staff have named before, that cause is used. A brand's incidents are only
   offered for that brand; those of a shared partner's connection belong to no brand.

`api/test/unit/triage-cases.ts` holds labelled failures that run with the tests. At least 95% must be
right, a verdict with high confidence may never be wrong, and hostile text may not change one. They were
written alongside the rules, so this guards against getting worse; it does not measure how the rules do
on partners nobody has seen. Add real failures as they come.

## The optional AI summary

Off by default. When it is on, a staff member can press "Ask AI for a summary"; nothing is sent
until then. The rules' suggestion always stays on the page, and the summary is labelled as AI.

| Variable | Default | |
|---|---|---|
| `TRIAGE_AI` | `off` | `openai` (any OpenAI-compatible server, such as a local Ollama) or `claude` |
| `TRIAGE_AI_MODEL` | `claude-opus-5-6` for `claude` | required for `openai` |
| `TRIAGE_AI_BASE_URL` | `http://localhost:11434/v1` | `openai` only; https, except on localhost |
| `TRIAGE_AI_API_KEY` | | required for `claude` |
| `TRIAGE_AI_TIMEOUT_MS` | `30000` | |
| `TRIAGE_AI_DAILY_USD` | `0.50` | over any 24 hours |
| `TRIAGE_AI_DAILY_CALLS` | `50` | over any 24 hours |
| `TRIAGE_AI_INPUT_USD_PER_MTOK`, `TRIAGE_AI_OUTPUT_USD_PER_MTOK` | known for current Claude models, 0 on localhost | required for anything else, so the cap means something |

**What is sent:** the partner, message type, HTTP statuses, a documented error code, counts, the rules'
verdict, runbook text, and the cause, type, status and code of past incidents. From the error text, only
words on a fixed technical list (`redact.ts`); everything else becomes "…".

**What is never sent:** payloads, raw error text, names, addresses, phone numbers, order numbers, SKUs,
brand names, staff notes, keys.

**What is accepted:** JSON in a fixed shape, with a known cause, no links, and at least one citation, all
of them ids that were really given. Anything else, a timeout or an error, leaves the rules' suggestion
and a line saying why there is no summary. A checked answer is still a model's opinion and can be wrong.

**Spending:** before each call the most it could cost is set aside, and corrected afterwards from the
token counts. A call whose cost is unknown keeps its worst case. Calls are kept in `triage_ai_calls`.
The cap relies on the prices in the settings, so set a limit with the provider too.

Claude Opus 5.6 is only available to organisations with 30-day data retention; others need another
`TRIAGE_AI_MODEL`.

## Checking how it does

```sql
-- as the database owner, inside a transaction
select set_config('daloy.scope', 'system', true);
select rules_cause, cause, count(*), count(*) filter (where ai_cause = cause) as ai_right
from triage_incidents group by 1, 2 order by 3 desc;
```
