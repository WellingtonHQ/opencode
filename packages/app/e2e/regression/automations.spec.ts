import type { AutomationInfo } from "@opencode/client/promise"
import { expect, test } from "@playwright/test"
import { project, provider, REMOTE_SERVER, seed, SERVER, sessionHref } from "../utils/app"
import { mockServers } from "../utils/mock-server"
import { mockWorkspace } from "../utils/workspace"

test("inspects event and timer automations and manages the selected row", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const directory = "C:/OpenCode/Atlas"
  const now = Date.UTC(2026, 10, 17, 9, 10)

  const base = {
    projectID: "proj_atlas",
    directory: `${directory}/release`,
    tz: "UTC",
    sessionID: "ses_release",
    status: "active",
    runCount: 3,
    time: { created: now, updated: now },
  } as const

  const automations: AutomationInfo[] = [
    {
      ...base,
      id: "aut_deploy",
      name: "Release health watch",
      trigger: { type: "event", server: "deployments", event: "deployment.finished", args: { environment: "staging" } },
      action: {
        type: "code",
        code: 'console.log(`Deployment status: ${event.data.status}`)\nif (event.data.status === "failed")\n  return { send: { prompt: "Review the failed deployment." } }',
      },
      lastRunAt: now,
      lastOutcome: "fired",
      lastOutput: "Deployment status: succeeded",
    },
    {
      ...base,
      id: "aut_brief",
      name: "Morning release brief",
      trigger: { type: "cron", cron: "0 9 * * 1-5" },
      action: { type: "prompt", prompt: "Summarize release activity since yesterday.", to: { session: "ses_brief" } },
      nextDueAt: now + 86_400_000,
    },
    {
      ...base,
      id: "aut_smoke",
      name: "Nightly smoke test",
      trigger: { type: "cron", cron: "0 2 * * *" },
      action: { type: "shell", command: "bun run test:smoke --reporter=dot" },
      nextDueAt: now + 2 * 86_400_000,
      lastRunAt: now,
      lastOutcome: "fired",
      lastOutput: "Exit code: 0\n42 pass, 0 fail",
    },
    {
      ...base,
      id: "aut_docs",
      name: "Documentation review",
      status: "paused",
      trigger: { type: "every", every: "1 day" },
      action: { type: "prompt", prompt: "Review the documentation changes.", to: { subagent: "reviewer" } },
    },
  ]

  await mockWorkspace(page, {
    name: "Atlas",
    directory,
    project: { name: "Atlas (sample)" },
    hostname: "release-runner-03",
    commands: [{ name: "automation" }],
    sessions: [
      { id: "ses_release", title: "Release planning" },
      { id: "ses_brief", title: "Release notes" },
    ],
    automations,
    seed: {
      theme: { id: "oc-2", scheme: "dark" },
      settings: { appearance: { tabLayout: "vertical", sidebarOpen: true } },
    },
  })
  await page.goto(sessionHref("ses_release"))
  const nav = page.getByRole("button", { name: "Automations", exact: true })
  await nav.click()
  const detail = page.getByRole("article")
  await expect(page.getByRole("button", { name: /Morning release brief/ })).toContainText("Weekdays at 9:00 AM")
  await page.getByRole("button", { name: /Morning release brief/ }).click()
  await expect(detail).toContainText("Weekdays at 9:00 AM")
  await page.getByRole("button", { name: /Release health watch/ }).click()
  await expect(detail.getByRole("heading", { name: "Release health watch" })).toBeVisible()
  await expect(detail.getByText("deployment.finished from deployments", { exact: true })).toBeVisible()
  await expect(detail.getByText("release-runner-03")).toHaveCount(0)
  await detail.getByText("deployment.finished from deployments", { exact: true }).hover()
  await expect(page.getByRole("tooltip")).toContainText('environment = "staging"')
  await expect(detail.getByText("Next run")).toHaveCount(0)
  await expect(
    detail.getByText("Runs a script and messages the session if it returns send", { exact: false }),
  ).toBeVisible()
  await expect(detail.getByText(`${directory}/release`, { exact: true })).toBeVisible()
  await expect(detail.getByText("Deployment status: succeeded", { exact: true })).toBeVisible()
  await page.screenshot({ path: test.info().outputPath("automation-inspector.png"), animations: "disabled" })
  await expect(nav).toHaveText("Automations")
  await detail.getByRole("button", { name: "Pause", exact: true }).click()
  await expect(detail.getByRole("button", { name: "Resume", exact: true })).toBeVisible()
  await expect(nav).toHaveText("Automations")
  await detail.getByRole("button", { name: "Resume", exact: true }).click()
  await expect(detail.getByRole("button", { name: "Pause", exact: true })).toBeVisible()
  await detail.getByRole("button", { name: "Delete", exact: true }).click()
  await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click()
  await expect(page.getByRole("button", { name: /Release health watch/ })).toHaveCount(0)
  await expect(detail.getByText("Next run")).toBeVisible()
  await expect(detail.getByRole("button", { name: "Release planning" })).toBeVisible()
  await expect(detail.getByRole("button", { name: "Release notes" })).toBeVisible()
  await page.getByRole("button", { name: /Nightly smoke test/ }).click()
  await expect(detail.getByText("bun run test:smoke --reporter=dot", { exact: true })).toBeVisible()

  const run = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/api/experimental/automation/aut_smoke/run"),
  )

  await detail.getByRole("button", { name: "Run now", exact: true }).click()
  await run
  await expect(detail.getByRole("button", { name: "Running…", exact: true })).toBeVisible()
  await expect(detail.getByText("Running", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: /Nightly smoke test/ })).toContainText("Running")

  await page.getByRole("button", { name: /Documentation review/ }).click()
  await expect(detail.getByText("Sends a prompt to a new reviewer subagent")).toBeVisible()
  await expect(detail.getByRole("button", { name: "Run now", exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "New automation" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("heading", { name: "New automation" })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeDisabled()
})

test("creates an automation from the form with a pinned model", async ({ page }) => {
  const directory = "C:/OpenCode/Forge"
  const creates: unknown[] = []
  await mockWorkspace(page, {
    name: "Forge",
    directory,
    project: { name: "Forge (sample)" },
    commands: [{ name: "automation" }],
    sessions: [{ id: "ses_target", title: "Release planning" }],
    provider: provider({ id: "qwen3.8", name: "Qwen 3.8" }, { id: "gpt-test", name: "GPT Test" }),
    onAutomationCreate: ({ body }) => void creates.push(body),
  })
  await page.goto("/automations")
  await expect(page.getByRole("heading", { name: "No automations yet" })).toBeVisible()
  await page.getByRole("button", { name: "Create an automation" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("heading", { name: "New automation" })).toBeVisible()
  const create = dialog.getByRole("button", { name: "Create", exact: true })
  await expect(create).toBeDisabled()

  await dialog.getByPlaceholder("e.g. Inbox cleanup").fill("Nightly smoke")
  await dialog.getByPlaceholder("The message to send each run").fill("Summarize the release notes")
  await dialog.getByRole("button", { name: "Choose a session" }).click()
  await page.getByRole("option", { name: "Release planning" }).click()
  await dialog.getByPlaceholder("e.g. 1 hour").fill("1 hour")
  await dialog.getByRole("button", { name: "Session's model" }).click()
  await page.getByRole("option", { name: "Qwen 3.8" }).click()
  await expect(create).toBeEnabled()
  await create.click()

  await expect.poll(() => creates).toEqual([
    {
      directory,
      name: "Nightly smoke",
      trigger: { type: "every", every: "1 hour" },
      action: {
        type: "prompt",
        prompt: "Summarize the release notes",
        to: { session: "ses_target" },
        model: { providerID: "opencode", id: "qwen3.8" },
      },
    },
  ])
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("button", { name: /Nightly smoke/ })).toBeVisible()
})

test("edits an automation's name, schedule, model and expiry from the inspector", async ({ page }) => {
  const directory = "C:/OpenCode/Forge"
  const updates: unknown[] = []
  const now = Date.UTC(2026, 10, 17, 9, 10)
  await mockWorkspace(page, {
    name: "Forge",
    directory,
    project: { name: "Forge (sample)" },
    commands: [{ name: "automation" }],
    sessions: [{ id: "ses_target", title: "Release planning" }],
    provider: provider({ id: "qwen3.8", name: "Qwen 3.8" }, { id: "gpt-test", name: "GPT Test" }),
    automations: [
      {
        id: "aut_brief",
        projectID: "proj_forge",
        directory,
        name: "Morning brief",
        tz: "UTC",
        status: "active",
        runCount: 0,
        time: { created: now, updated: now },
        trigger: { type: "every", every: "1 hour" },
        action: { type: "prompt", prompt: "Summarize the release notes.", to: { session: "ses_target" } },
        expires: now + 7 * 86_400_000,
      },
    ],
    onAutomationUpdate: ({ body }) => void updates.push(body),
  })
  await page.goto("/automations")
  const detail = page.getByRole("article")
  await expect(detail.getByRole("heading", { name: "Morning brief" })).toBeVisible()
  await detail.getByRole("button", { name: "Edit", exact: true }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("heading", { name: "Edit automation" })).toBeVisible()

  // The form is prefilled from the automation.
  await expect(dialog.getByPlaceholder("e.g. Inbox cleanup")).toHaveValue("Morning brief")
  await expect(dialog.getByPlaceholder("The message to send each run")).toHaveValue("Summarize the release notes.")
  await expect(dialog.getByRole("button", { name: "Release planning" })).toBeVisible()
  await expect(dialog.getByPlaceholder("e.g. 1 hour")).toHaveValue("1 hour")
  await expect(dialog.getByPlaceholder("e.g. America/Los_Angeles")).toHaveValue("UTC")
  await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeEnabled()

  await dialog.getByPlaceholder("e.g. Inbox cleanup").fill("Nightly brief")
  await dialog.getByPlaceholder("e.g. 1 hour").fill("2 hours")
  await dialog.getByPlaceholder("Optional, e.g. in 7 days").fill("")
  await dialog.getByRole("button", { name: "Session's model" }).click()
  await page.getByRole("option", { name: "Qwen 3.8" }).click()

  const save = dialog.getByRole("button", { name: "Save", exact: true })
  await save.click()

  await expect.poll(() => updates).toEqual([
    {
      name: "Nightly brief",
      trigger: { type: "every", every: "2 hours", tz: "UTC" },
      action: {
        type: "prompt",
        prompt: "Summarize the release notes.",
        to: { session: "ses_target" },
        model: { providerID: "opencode", id: "qwen3.8" },
      },
      expires: null,
    },
  ])
  await expect(dialog).toHaveCount(0)
  await expect(detail.getByRole("heading", { name: "Nightly brief" })).toBeVisible()
  await expect(detail).toContainText("Every 2 hours")
  await expect(detail.getByText("Expires", { exact: true })).toHaveCount(0)
})

test("keeps the entry for an empty server and withdraws New automation when the server removes its command", async ({
  page,
}) => {
  let enabled = true

  const { push, directory } = await mockWorkspace(page, {
    name: "Empty",
    commands: () => (enabled ? [{ name: "automation" }] : []),
  })

  await page.goto("/automations")
  await expect(page.getByRole("heading", { name: "No automations yet" })).toBeVisible()
  enabled = false
  await push([
    { id: "evt_automation_disabled", created: 1, type: "command.updated", location: { directory }, data: {} },
  ])
  await expect(page.getByRole("button", { name: "New automation" })).toHaveCount(0)
  await expect(page.getByRole("heading", { name: "No automations yet" })).toBeVisible()
  await expect(page.getByRole("button", { name: "Automations", exact: true })).toBeVisible()
})

test("manages a watch outside open locations and opens the recipient instead of its last viewed child", async ({
  page,
}) => {
  const directory = "/projects/repo"
  const docs = `${directory}/docs`
  await mockWorkspace(page, {
    name: "Repo",
    directory,
    commands: (dir) => (dir === docs ? [{ name: "automation" }] : []),
    automations: [
      {
        id: "aut_docs",
        projectID: "proj_repo",
        directory: docs,
        name: "Review docs",
        tz: "UTC",
        trigger: { type: "every", every: "1 day" },
        action: { type: "prompt", prompt: "Review new documentation.", to: { session: "ses_parent" } },
        status: "active",
        runCount: 0,
        time: { created: 1, updated: 1 },
      },
    ],
    sessions: [
      { id: "ses_parent", title: "Docs planning" },
      { id: "ses_child", title: "Research notes", parentID: "ses_parent" },
    ],
    seed: {
      storage: {
        "opencode.window.browser.dat:tabs": [
          {
            type: "session",
            sessionId: "ses_parent",
            server: SERVER,
            routeSessionId: "ses_child",
            routeParentId: "ses_parent",
          },
        ],
      },
    },
  })
  await page.goto(sessionHref("ses_child"))
  await expect(page.getByRole("heading", { name: "Research notes", exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Automations", exact: true }).click()
  const detail = page.getByRole("article")
  await expect(detail.getByRole("heading", { name: "Review docs" })).toBeVisible()
  await expect(detail.getByText(docs, { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "New automation" })).toBeVisible()
  await detail.getByRole("button", { name: /Docs planning|ses_parent/ }).click()
  await expect(page).toHaveURL(sessionHref("ses_parent"))
  await expect(page.locator('[data-component="composer-editor"]')).toBeEditable()
})

test("keeps identically keyed automations on separate servers and opens the form for the selected row", async ({
  page,
}) => {
  const servers = [SERVER, REMOTE_SERVER] as const
  await mockServers(
    page,
    Object.fromEntries(
      servers.map((server) => {
        const name = server === SERVER ? "Local" : "Remote"
        const directory = `/projects/${name.toLowerCase()}`

        const row: AutomationInfo = {
          id: "aut_brief",
          name: `${name} brief`,
          projectID: "proj_shared",
          directory: `${directory}/worktrees/docs`,
          status: "active",
          runCount: 0,
          trigger: { type: "at", at: "2027-01-04T09:00" },
          tz: "UTC",
          action: { type: "prompt", prompt: "Review the release notes.", to: { session: "ses_notes" } },
          time: { created: 1, updated: 1 },
        }

        return [
          server,
          {
            directory,
            project: project({ id: row.projectID, directory, name: `${name} project` }),
            provider: provider(),
            pageMessages: () => ({ items: [] }),
            sessions: [],
            commands: [{ name: "automation" }],
            automations: [row],
          },
        ]
      }),
    ),
  )
  await seed(page, {
    servers: [REMOTE_SERVER],
    usedProjects: { local: ["proj_shared"], [REMOTE_SERVER]: ["proj_shared"] },
  })
  await page.goto("/automations")
  await page.getByRole("button", { name: /Remote brief/ }).click()
  const detail = page.getByRole("article")
  await expect(detail.getByText("Remote project", { exact: true })).toBeVisible()
  await expect(detail.getByText("Created by")).toHaveCount(0)
  await expect(detail.getByRole("button", { name: "another session" })).toBeVisible()
  const directory = "/projects/remote/worktrees/docs"
  await expect(detail.getByText(directory, { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "New automation" }).click()
  const dialog = page.getByRole("dialog")
  await expect(dialog.getByRole("heading", { name: "New automation" })).toBeVisible()
  await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeDisabled()
})
