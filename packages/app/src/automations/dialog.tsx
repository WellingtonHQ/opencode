import { createEffect, createMemo, createResource, Show, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { Match } from "effect"
import { Button } from "@opencode/ui/button"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@opencode/ui/dialog"
import { Divider } from "@opencode/ui/divider"
import { Field } from "@opencode/ui/field"
import { Select } from "@opencode/ui/select"
import { SegmentedControl, SegmentedControlItem } from "@opencode/ui/segmented-control"
import { TextInput } from "@opencode/ui/text-input"
import { Textarea } from "@opencode/ui/textarea"
import { useDialog } from "@opencode/ui/context/dialog"
import type {
  AutomationInfo,
  ExperimentalAutomationCreateInput,
  ExperimentalAutomationUpdateInput,
} from "@opencode/client/promise"
import { Model } from "@opencode/schema/model"
import { useLanguage } from "@/runtime/i18n/language"
import { formatServerError } from "@/runtime/server/errors"
import { normalizeProviderList } from "@/runtime/server/global-sync/utils"
import type { ServerCtx } from "@/runtime/server/runtime"
import { sessionLabel } from "@/session/title"
import { triggerLabel } from "./format"

type Kind = "every" | "cron" | "once"

type ModelOption = { key: string; name: string; group: string }

// A form-created automation has no creating Session, so its prompt can only target an existing one.
const SESSION_MODEL = "__session_model__"

// A saved model the catalog no longer lists: keep it selectable so saving does not drop it.
const CURRENT_MODEL = "__current_model__"

export const AutomationDialog: Component<{
  ctx: ServerCtx
  directory: string
  /** When set, the form edits this automation instead of creating one. */
  initial?: AutomationInfo
  onSaved: () => void
}> = (props) => {
  const language = useLanguage()
  const dialog = useDialog()
  const initial = props.initial
  const editing = initial !== undefined

  const initialAction = initial?.action
  const actionIsPrompt = (initialAction?.type ?? "prompt") === "prompt"
  const eventTrigger = initial?.trigger.type === "event"
  const subagentTarget = initialAction?.type === "prompt" ? initialAction.to.subagent : undefined
  const initialModel = initialAction?.type === "prompt" ? initialAction.model : undefined
  const initialTrigger = initial?.trigger

  // SAFETY: the handlers only return the three Kind literals; Effect 4 Unify widens them to string.
  const initialKind: Kind = Match.value(initialTrigger?.type).pipe(
    Match.when("at", () => "once"),
    Match.when("cron", () => "cron"),
    Match.orElse(() => "every"),
  ) as Kind

  const [form, setForm] = createStore({
    name: initial?.name ?? "",
    prompt: initialAction?.type === "prompt" ? initialAction.prompt : "",
    // SAFETY: the picker only ever writes one of the three Kind literals.
    kind: initialKind,
    every: initialTrigger?.type === "every" ? initialTrigger.every : "",
    cron: initialTrigger?.type === "cron" ? initialTrigger.cron : "",
    // A fired `at` keeps its past time, which the server rejects; start empty so a new one is picked.
    once: initialTrigger?.type === "at" && initial?.nextDueAt ? initialTrigger.at : "",
    timezone: initial && !eventTrigger ? initial.tz : "",
    target:
      initialAction?.type === "prompt" && initialAction.to.session !== undefined ? initialAction.to.session : "",
    // Edit mode fills this from the saved model once the catalog options land.
    modelKey: editing ? "" : SESSION_MODEL,
    expires: initial?.expires ? new Date(initial.expires).toISOString() : "",
    // SAFETY: the form starts without an error; only submit writes one.
    error: undefined as string | undefined,
    busy: false,
  })

  const [sessions] = createResource(async () => {
    if (editing && !actionIsPrompt) return []

    const response = await props.ctx.sdk.api.session.list({
      directory: props.directory,
      parentID: null,
      limit: 200,
      order: "desc",
    })

    return response.data.filter((session) => !session.parentID && session.time.archived === undefined)
  })

  const sessionOptions = createMemo(() =>
    sessions.state === "ready" ? sessions.latest.map((session) => ({ key: session.id, name: sessionLabel(session) })) : [],
  )

  // The catalog comes from the dialog server context, not the active server.
  const providerCatalog = createMemo(() => {
    const provider = props.ctx.data.location.provider.list({ directory: props.directory })

    const model = props.ctx.data.location.model.list({ directory: props.directory })

    if (!provider || !model) return undefined

    return normalizeProviderList(provider, model)
  })

  createEffect(() => {
    void Promise.all([
      props.ctx.data.location.provider.sync({ directory: props.directory }),
      props.ctx.data.location.model.sync({ directory: props.directory }),
    ]).catch(() => undefined)
  })

  const modelOptions = createMemo<ModelOption[]>(() => {
    const catalog = providerCatalog()

    if (!catalog) return []

    return catalog.connected
      .flatMap((providerID) => {
        const provider = catalog.all.get(providerID)

        if (!provider) return []

        return Object.values(provider.models).map((model) => ({
          key: `${provider.id}:${model.id}`,
          name: model.name,
          group: provider.name,
        }))
      })
      .toSorted((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name))
  })

  const modelOptionsAll = createMemo<ModelOption[]>(() => [
    ...(initialModel
      ? [{ key: CURRENT_MODEL, name: language.t("automations.edit.currentModel"), group: "" }]
      : []),
    { key: SESSION_MODEL, name: language.t("automations.create.modelPlaceholder"), group: "" },
    ...modelOptions(),
  ])

  // The saved model may predate the catalog (a disconnected provider); pick it once the options land.
  createEffect(() => {
    if (!editing || form.modelKey !== "") return
    const key = initialModel ? `${initialModel.providerID}:${initialModel.id}` : undefined
    setForm(
      "modelKey",
      key && modelOptions().some((option) => option.key === key) ? key : initialModel ? CURRENT_MODEL : SESSION_MODEL,
    )
  })

  const modelChoice = createMemo(() => {
    const key = form.modelKey

    if (key === SESSION_MODEL || key === CURRENT_MODEL) return undefined

    const separator = key.indexOf(":")

    if (separator < 0) return undefined

    // A model the catalog dropped (disconnected provider) is not a valid pick.
    if (!modelOptions().some((option) => option.key === key)) return undefined

    // SAFETY: keys are built as providerID:modelID from the catalog entries above.
    return { providerID: key.slice(0, separator), id: key.slice(separator + 1) } as Model.Ref
  })

  const triggerField = () => {
    if (form.kind === "every") return "every"

    if (form.kind === "cron") return "cron"

    return "once"
  }

  const triggerValue = () => {
    if (form.kind === "every") return form.every

    if (form.kind === "cron") return form.cron

    return form.once
  }

  const triggerPlaceholder = () => {
    if (form.kind === "every") return language.t("automations.create.everyPlaceholder")

    if (form.kind === "cron") return language.t("automations.create.cronPlaceholder")

    return language.t("automations.create.oncePlaceholder")
  }

  // An event trigger's label, shown in place of the locked schedule fields.
  const eventLabel = () =>
    initial && initial.trigger.type === "event" ? triggerLabel(initial, language) : undefined

  // The read-only body of a code/shell action, shown in edit mode.
  const actionText = () =>
    Match.value(initialAction).pipe(
      Match.when({ type: "code" }, (action) => action.code),
      Match.when({ type: "shell" }, (action) => action.command),
      Match.orElse(() => ""),
    )

  const ready = () =>
    form.name.trim() !== "" &&
    (actionIsPrompt
      ? form.prompt.trim() !== "" && (form.target !== "" || subagentTarget !== undefined)
      : true) &&
    (eventTrigger ? true : triggerValue().trim() !== "")

  function buildTrigger(value: string, tz: string | undefined): ExperimentalAutomationCreateInput["trigger"] {
    if (form.kind === "every") return tz ? { type: "every", every: value, tz } : { type: "every", every: value }

    if (form.kind === "cron") return tz ? { type: "cron", cron: value, tz } : { type: "cron", cron: value }

    return tz ? { type: "at", at: value, tz } : { type: "at", at: value }
  }

  function createAction(): ExperimentalAutomationCreateInput["action"] {
    const model = modelChoice()
    const prompt = form.prompt.trim()
    const to = { session: form.target }

    return model ? { type: "prompt", prompt, to, model } : { type: "prompt", prompt, to }
  }

  function editAction(): ExperimentalAutomationUpdateInput["action"] {
    if (!initial) return { type: "prompt", prompt: form.prompt.trim(), to: { session: form.target } }

    if (initial.action.type !== "prompt") return initial.action
    const model = modelChoice() ?? (form.modelKey === CURRENT_MODEL ? initial.action.model : undefined)
    // The form cannot express a subagent target; keep the one the automation already has.
    const to = subagentTarget !== undefined ? initial.action.to : { session: form.target }
    const prompt = form.prompt.trim()

    return model ? { type: "prompt", prompt, to, model } : { type: "prompt", prompt, to }
  }

  function submit() {
    if (form.busy || !ready()) return

    const name = form.name.trim()
    const expires = form.expires.trim()

    // An event watch's trigger is part of its authorization; the form keeps it as-is.
    const trigger =
      initial && initial.trigger.type === "event"
        ? initial.trigger
        : buildTrigger(triggerValue().trim(), form.timezone.trim() || undefined)

    const base = {
      directory: props.directory,
      name,
      trigger,
      action: createAction(),
    }

    const create: ExperimentalAutomationCreateInput = expires === "" ? base : { ...base, expires }

    setForm({ error: undefined, busy: true })

    const request =
      editing && initial
        ? props.ctx.sdk.api.experimental.automation.update({
            automationID: initial.id,
            name,
            trigger,
            action: editAction(),
            expires: expires === "" ? null : expires,
          })
        : props.ctx.sdk.api.experimental.automation.create(create)

    void request
      .then(() => {
        props.onSaved()
        dialog.close()
      })
      .catch((error) => setForm("error", formatServerError(error, language.t)))
      .finally(() => setForm("busy", false))
  }

  return (
    <Dialog fit>
      <DialogHeader hideClose>
        <DialogTitle>{language.t(editing ? "automations.edit.title" : "automations.create.title")}</DialogTitle>
      </DialogHeader>
      <Divider />
      <DialogBody class="flex w-full min-w-0 flex-col px-4 pt-4 pb-2">
        <div class="flex w-full min-w-0 flex-col gap-5">
          <Field>
            <Field.Label>{language.t("automations.create.name")}</Field.Label>
            <TextInput
              class="w-full"
              value={form.name}
              placeholder={language.t("automations.create.namePlaceholder")}
              disabled={form.busy}
              autofocus
              onInput={(event) => setForm("name", event.currentTarget.value)}
            />
          </Field>

          <Show when={actionIsPrompt} fallback={
            <Field>
              <Field.Label>{language.t("automations.action")}</Field.Label>
              <pre
                dir="ltr"
                class="m-0 overflow-auto rounded-[6px] bg-v2-background-bg-layer-01 px-3 py-2 font-mono text-[12px] leading-5 text-v2-text-text-base select-text"
              >
                {actionText()}
              </pre>
              <span class="text-12-medium text-text-weak">{language.t("automations.edit.actionReadOnly")}</span>
            </Field>
          }>
            <Field>
              <Field.Label>{language.t("automations.create.prompt")}</Field.Label>
              <Textarea
                class="w-full"
                value={form.prompt}
                placeholder={language.t("automations.create.promptPlaceholder")}
                disabled={form.busy}
                onInput={(event) => setForm("prompt", event.currentTarget.value)}
              />
            </Field>

            <Field>
              <Field.Label>{language.t("automations.create.target")}</Field.Label>
              <Show
                when={subagentTarget === undefined}
                fallback={
                  <span class="text-12-medium text-text-weak">
                    {language.rich("automations.do.subagent", { agent: subagentTarget ?? "" })}
                  </span>
                }
              >
                <Select
                  class="w-full"
                  placeholder={language.t("automations.create.targetPlaceholder")}
                  disabled={form.busy}
                  options={sessionOptions()}
                  current={sessionOptions().find((option) => option.key === form.target)}
                  value={(option) => option.key}
                  label={(option) => option.name}
                  onSelect={(option) => setForm("target", option?.key ?? "")}
                />
                <Show when={sessions.state === "ready" && sessionOptions().length === 0}>
                  <span class="text-12-medium text-text-weak">{language.t("automations.create.noSessions")}</span>
                </Show>
              </Show>
              <span class="text-12-medium text-text-weak">{language.t("automations.create.targetHint")}</span>
            </Field>

            <Field>
              <Field.Label>{language.t("automations.create.model")}</Field.Label>
              <Select<ModelOption>
                class="w-full"
                disabled={form.busy}
                options={modelOptionsAll()}
                current={modelOptionsAll().find((option) => option.key === form.modelKey)}
                groupBy={(option) => option.group}
                value={(option) => option.key}
                label={(option) => option.name}
                onSelect={(option) => setForm("modelKey", option?.key ?? SESSION_MODEL)}
              />
              <span class="text-12-medium text-text-weak">{language.t("automations.create.modelHint")}</span>
            </Field>
          </Show>

          <div class="flex w-full min-w-0 flex-col gap-2">
            <Show when={eventLabel()}>
              {(label) => <span class="text-12-medium text-text-weak">{label()}</span>}
            </Show>
            <SegmentedControl
              class="segmented-control-v2--auto"
              value={form.kind}
              disabled={form.busy || eventTrigger}
              onChange={(value) => {
                if (!value) return
                // SAFETY: the control only renders the three Kind values.
                setForm("kind", value as Kind)
              }}
            >
              <SegmentedControlItem value="every">{language.t("automations.create.whenEvery")}</SegmentedControlItem>
              <SegmentedControlItem value="cron">{language.t("automations.create.whenCron")}</SegmentedControlItem>
              <SegmentedControlItem value="once">{language.t("automations.create.whenOnce")}</SegmentedControlItem>
            </SegmentedControl>
            <TextInput
              class="w-full"
              value={triggerValue()}
              placeholder={triggerPlaceholder()}
              disabled={form.busy || eventTrigger}
              onInput={(event) => setForm(triggerField(), event.currentTarget.value)}
            />
          </div>

          <Show when={!eventTrigger}>
            <Field>
              <Field.Label>{language.t("automations.create.timezone")}</Field.Label>
              <TextInput
                class="w-full"
                value={form.timezone}
                placeholder={language.t("automations.create.timezonePlaceholder")}
                disabled={form.busy}
                onInput={(event) => setForm("timezone", event.currentTarget.value)}
              />
            </Field>
          </Show>

          <Field>
            <Field.Label>{language.t("automations.create.expires")}</Field.Label>
            <TextInput
              class="w-full"
              value={form.expires}
              placeholder={language.t("automations.create.expiresPlaceholder")}
              disabled={form.busy}
              onInput={(event) => setForm("expires", event.currentTarget.value)}
            />
          </Field>

          <Show when={form.error}>
            <span class="block text-12-medium text-icon-critical-base">{form.error}</span>
          </Show>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="neutral" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </Button>
        <Button type="button" variant="contrast" disabled={form.busy || !ready()} onClick={submit}>
          {language.t(editing ? "automations.edit.submit" : "automations.create.submit")}
        </Button>
      </DialogFooter>
    </Dialog>
  )
}