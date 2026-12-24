Sources: ECC skills/e2e-testing/SKILL.md at pinned rev 4adeee6732a12d1540f49a4d50a38ce8c97f9a53 (MIT), shortened.

# Playwright end-to-end tests

Use the repo's Playwright config, fixtures and page objects first. Read `playwright.config.ts` and one existing spec before writing a new one. Specs normally live under `e2e/` or `tests/e2e/`.

Structure
- One spec file per user flow or feature. Group with `test.describe`. Each test sets up its own state and does not depend on test order.
- Page objects hold locators and actions: `page.getByTestId('x')` or `page.locator('[data-testid="x"]')`, plus methods like `goto()` and `search(q)`. Assertions stay in the spec.
- Prefer role and test-id locators (`getByRole`, `getByTestId`) over CSS paths or text that copy changes.
- Put shared login and data setup in fixtures. Reuse saved auth state instead of logging in through the UI in every test.

Stable waits
- Use locator actions (`locator.click()`, `locator.fill()`): they wait until the element is ready. Do not call `page.click(selector)` on a node that may not exist yet.
- Assert with web-first `expect(locator).toBeVisible()` and `toContainText()`: they retry. Do not read a value once and assert on it.
- Wait for a named signal: `page.waitForResponse(...)`, an element state, or a URL. `page.waitForTimeout(ms)` is a delay that hides a race.
- Start `waitForResponse` before the action that triggers the request, then await both.
- For animation, wait until the target is visible and stable, then act.
- Mock or stub only the network and third parties you do not control. Do not call real payment, email or chain endpoints. Skip tests that touch real money on production.

Config
- In CI: `forbidOnly: !!process.env.CI`, `retries: 2`, `workers: 1`.
- Use `trace: 'on-first-retry'`, `screenshot: 'only-on-failure'`, `video: 'retain-on-failure'`.
- `webServer` starts the app and uses `reuseExistingServer: !process.env.CI`.
- Set `baseURL` from an env var so the same suite runs against local and staging.

Flaky tests
- Reproduce first: `npx playwright test path/to/file.spec.ts --repeat-each=10`.
- Find the cause (race, network timing, animation, shared data) and fix it. Retries are a safety net, not a fix.
- If a flaky test cannot be fixed now, mark it `test.fixme(true, 'reason and issue link')` so the skip is visible. Do not delete it.

CI
- Install browsers with `npx playwright install --with-deps`.
- Upload `playwright-report/` and traces with `if: always()` so a failed run keeps its evidence.

Report
- When you ran specs, state which, the command, and the pass, fail and flaky counts you saw; when you could not (read-only brief), name the spec command and the existing report you read. For a failure, give `file:line`, the error, and the screenshot or trace path.
