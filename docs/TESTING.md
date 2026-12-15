# Tests

```bash
npm test
```

Vitest runs 41 tests against an in-memory SQLite database with demo data reloaded before each test. "Today" is pinned to Friday 11 December 2026 so date handling is repeatable. Conversations run through the real Pi Agent Core loop with the deterministic demo model, so tool calls, governance, retries and persistence are exercised exactly as in the app. Test data is created per test and never touches `data/app.db`.

| # | Requirement | Test |
| --- | --- | --- |
| 1 | Leave application in one message | `functional.test.ts` › 1 |
| 2 | Leave application over several messages, no repeated questions | `functional.test.ts` › 2 |
| 3 | Missing information detected | `functional.test.ts` › 3 |
| 4 | Correct previously entered dates | `functional.test.ts` › 4 |
| 5 | Change leave type | `functional.test.ts` › 5 |
| 6 | Leave day calculation (weekends, holidays) | `functional.test.ts` › 6 |
| 7 | Insufficient balance | `functional.test.ts` › 7 |
| 8 | Overlapping leave | `functional.test.ts` › 8 |
| 9 | IT access request | `functional.test.ts` › 9 |
| 10 | General business request | `functional.test.ts` › 10 |
| 11 | Conditional questions | `functional.test.ts` › 11 |
| 12 | Edit before confirmation | `functional.test.ts` › 12 |
| 13 | Intent routing | `workflow.test.ts` › 13 |
| 14 | Multiple backend tools | `workflow.test.ts` › 14 |
| 15 | Pause for approval | `workflow.test.ts` › 15 |
| 16 | Resume after approval | `workflow.test.ts` › 16, 16b |
| 17 | Rejection | `workflow.test.ts` › 17, 17b (information request) |
| 18 | Unauthorised data access | `security.test.ts` › 18 |
| 19 | No submission without confirmation | `security.test.ts` › 19 |
| 20 | Unauthorised tool execution | `security.test.ts` › 20 |
| 21 | Other employees' applications | `security.test.ts` › 21 |
| 22 | Save draft | `recovery.test.ts` › 22 |
| 23 | Resume draft | `recovery.test.ts` › 23 |
| 24 | Restore after interruption (restart) | `recovery.test.ts` › 24 |
| 25 | Recover from backend timeout | `recovery.test.ts` › 25 |
| 26 | No duplicate after retry | `recovery.test.ts` › 26 |
| 27 | Preserve state after failure | `recovery.test.ts` › 27, 27b (approval outage), 27c (slow backend) |
| 28 | New template through configuration | `extensibility.test.ts` › 28 |
| 29 | Business rule change through configuration | `extensibility.test.ts` › 29 |
| 30 | Existing workflows still work | `extensibility.test.ts` › 30 |

`harness.test.ts` adds loop protection, tool-call limits, the max-steps abort, message de-duplication, transcript pruning, log redaction, run event recording and date parsing.

As a check that the suite catches regressions, disabling the confirmation gate in `server/harness/executor.ts` makes test 19 fail.
