export * as ShellTool from "./shell.js"

import { ToolFailure } from "@opencode/ai/effect"
// Collides with effect's Context (used for the stall references below), so the plugin context keeps an alias.
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import type { ShellCreateBefore } from "@opencode/plugin/effect/shell"
import { ID } from "@opencode/schema/shell"
import type { Shell as ShellSchema } from "@opencode/schema/shell"
import { ShellPersistent } from "@opencode/schema/shell-persistent"
import { Tool } from "@opencode/schema/tool"
import path from "path"
import { Clock, Context, Deferred, Duration, Effect, Exit, Fiber, Option, PlatformError, Schema, Schedule, Stream, Struct } from "effect"
import { Agent } from "../../agent.js"
import { Bus } from "../../bus.js"
import { Config } from "../../config.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { CodeModeTool } from "../../codemode/tool.js"
import { Environment } from "../../environment/index.js"
import { EnvironmentPath } from "../../environment/path.js"
import { Environments } from "../../environments.js"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"
import { FileAccess } from "../../file-access.js"
import { Machine } from "../../machine/index.js"
import { Permission } from "../../permission.js"
import { RipgrepBinary } from "../../ripgrep/binary.js"
import { AbsolutePath, NonNegativeInt, PositiveInt } from "../../schema.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { SessionSchema } from "../../session/schema.js"
import { Shell } from "../../shell.js"
import { ShellPermissions } from "../../shell/permissions.js"
import { ShellSelect } from "../../shell/select.js"
import { ShellResult } from "../../shell/result.js"
import { Workspace } from "../../workspace.js"
import { toolFailure } from "../runtime.js"

export const name = "shell"
export const DEFAULT_TIMEOUT_MS = 2 * 60 * 1_000
const MAX_TIMEOUT_MS = 10 * 60 * 1_000
// A Code Mode command's timeout stops it: there it never moves to the background.
export const CODEMODE_TIMEOUT_MS = 10 * 60 * 1_000
export const CODEMODE_MAX_TIMEOUT_MS = 2 * 60 * 60 * 1_000
export const CODEMODE_MAX_BYTES = 1024 * 1024 // 1 MiB
// How often the stall sweep looks at running commands, and how long a command can go without new output
// before its session is woken about it. The experimental.shell_stall_timeout config outranks the threshold.
export const StallSweep = Context.Reference<Duration.Input>("@opencode/ShellTool/StallSweep", {
  defaultValue: () => Duration.minutes(1),
})
export const StallThreshold = Context.Reference<Duration.Input>("@opencode/ShellTool/StallThreshold", {
  defaultValue: () => Duration.minutes(20),
})
// The floor of silence before a chatty command's own cadence can be called a stall.
export const StallMinSilence = Context.Reference<Duration.Input>("@opencode/ShellTool/StallMinSilence", {
  defaultValue: () => Duration.minutes(1),
})
// How many times a command's own output cadence it may go quiet before the cadence, not the threshold, judges it.
const STALL_CADENCE_FACTOR = 10
// How long a call the user interrupted waits for its stopped command to exit before settling with the output so far.
const INTERRUPT_WAIT = "500 millis"

export const BACKGROUND_INSTRUCTION =
  "You will be notified automatically when the command finishes. The notification will include the command's output. Unless the user explicitly asks otherwise, DO NOT poll for completion, even if you need the final result to continue. Repeatedly sleeping and reading or searching the output file is polling, not useful work. You may read the current output if it lets you do useful work now, but do not repeatedly check it while waiting for the command to finish. Keep working on anything that does not depend on the result. If you have nothing else to do, end your response; you will be resumed automatically when the command finishes."
const OS =
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : process.platform === "linux"
        ? "Linux"
        : process.platform
const description = (shell?: string, codeMode = false, codeModeTimeout = false, persistent = false) =>
  [
    "Execute a shell command and return its output.",
    ...(shell ? [`Commands run on ${OS} using ${shell}.`] : []),
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    // Code Mode has no background parameter, and no timeout without codemode_shell_timeout.
    ...(codeMode
      ? [
          codeModeTimeout
            ? "A command still running after its timeout is stopped and the call throws."
            : "Commands run until they exit.",
        ]
      : [
          "Commands still running after their timeout move to the background.",
          "Background commands return immediately, and you will be notified when they complete.",
        ]),
    ...(persistent ? [ShellPersistent.wording.cleanup] : []),
    "The current session ID is available in the OPENCODE_SESSION_ID environment variable.",
  ].join(" ")

const withPersistent = <Fields extends Schema.Struct.Fields>(base: Schema.Struct<Fields>) =>
  Schema.Struct({ ...base.fields, ...ShellPersistent.inputFields })

// The stall notice is only promised while the sweep is enabled: a build with the flag off never sends
// one, so the description must not promise one, and the expect field that feeds it is not advertised.
const shellFields = (stall: boolean) => ({
  command: Schema.String.annotate({ description: "Shell command string to execute" }),
  workdir: Schema.optionalKey(Schema.String).annotate({
    description:
      "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
  }),
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Optional timeout in milliseconds. The foreground wait defaults to ${DEFAULT_TIMEOUT_MS} and is capped at ${MAX_TIMEOUT_MS} (10 minutes). After that, the command moves to the background and you will be notified when it finishes. With background: true, an explicit timeout stops the command.`,
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description: `Run the command in the background and return immediately (useful for dev servers and long-running builds). You do not need to use '&' at the end of the command when using this parameter. You will be notified when it completes.${
      stall ? " If it stops producing output for a while, you will be told it has stalled." : ""
    } DO NOT poll for completion.`,
  }),
})
// Positive, so an expectation of zero cannot fire the over-expected check on the first sweep.
const expectField = Schema.optionalKey(PositiveInt).annotate({
  description:
    "The duration in milliseconds you expect the command to take. You will be told if it is still running after twice that long.",
})

const input = (stall = false, persistent = false) => {
  const base = stall ? Schema.Struct({ ...shellFields(stall), expect: expectField }) : Schema.Struct(shellFields(stall))
  return persistent ? withPersistent(base) : base
}

// The executor's input: the superset that includes the stall-only field.
export const Input = Schema.Struct({ ...shellFields(true), expect: expectField })

// The progress-check tool's input: a script the model writes for one running background command.
export const WatchInput = Schema.Struct({
  shellID: Schema.String.annotate({
    description: "The shell ID of the background command to watch, from the shell result's metadata.",
  }),
  check: Schema.String.annotate({
    description:
      "A shell command that checks the watched command's progress. The watched command's output file path is in the OPENCODE_WATCH_LOG environment variable. It must print one line: progress, done, failed, or stalled, followed by a detail. It is run once before arming and must succeed within 10 seconds.",
  }),
  interval: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Milliseconds between checks. Defaults to 90000.",
  }),
})

// Code Mode never backgrounds, so the stall-only field stays out of its input.
const codeModeBase = Schema.Struct(shellFields(false))
const CodeModeInput = Schema.Struct(Struct.omit(codeModeBase.fields, ["timeout", "background"]))

const CodeModeTimeoutInput = Schema.Struct({
  ...CodeModeInput.fields,
  timeout: Schema.optionalKey(NonNegativeInt).annotate({
    description: `Stops the command and throws after this many milliseconds (default ${CODEMODE_TIMEOUT_MS}, max ${CODEMODE_MAX_TIMEOUT_MS}).`,
  }),
})

const CodeModePersistentInput = withPersistent(CodeModeInput)

const CodeModePersistentTimeoutInput = withPersistent(CodeModeTimeoutInput)

type StartInput = typeof Input.Type & ShellPersistent.Marker

const StructuredOutput = Schema.Struct({
  shellID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Present only while the command is still running in the background. You will be notified when it exits. A result without shellID is final.",
  }),
  exitCode: Schema.NullOr(Schema.Number).annotate({
    description:
      "The exit code once the command has exited: 0 means success. null while it is still running, or when a signal ended it.",
  }),
  signal: Schema.optionalKey(Schema.String).annotate({ description: "The signal that ended the command, if any" }),
  killed: Schema.optionalKey(Schema.String).annotate({
    description:
      "Why the command ended without an exit code, when the reason is known: the machine's worker restarted or lost the process, or the local process daemon stopped",
  }),
  truncated: Schema.Boolean,
  fullOutputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated or the command is running in the background",
  }),
  pid: Schema.optionalKey(NonNegativeInt).annotate({
    description: "Process ID while the command is running in the background",
  }),
  wallTimeSeconds: Schema.Number.annotate({ description: "Seconds since the command started" }),
  output: Schema.String.annotate({
    description:
      "Combined stdout and stderr as one string; there are no separate stdout or stderr fields. While shellID is present it is a notice instead, and the full output streams to fullOutputPath.",
  }),
})

// A Code Mode command is never moved to the background, so its result is always final.
const CodeModeOutput = Schema.Struct({
  ...Struct.omit(StructuredOutput.fields, ["shellID", "pid"]),
  fullOutputPath: Schema.optionalKey(Schema.String).annotate({
    description: "File with the full output, when output was truncated",
  }),
  output: Schema.String.annotate({
    description: "Combined stdout and stderr as one string; there are no separate stdout or stderr fields.",
  }),
})

// What a call's `start` decided, saved for its `wait` and `cancel`, which may run after a resume in another process.
const DurableData = Schema.Struct({
  shellID: Schema.String,
  command: Schema.String,
  timeout: Schema.Number,
  background: Schema.Boolean,
  automation: Schema.Boolean,
  timeoutBackgrounds: Schema.Boolean,
  ...ShellPersistent.fields,
})
type Data = typeof DurableData.Type

type Output = ReturnType<typeof ShellResult.output> & {
  status: "completed" | "running"
  wallTimeSeconds: number
  fullOutputPath?: string
  shellID?: string
  pid?: number
}

const resultMessages = (output: Output, timeout?: number) => {
  const notice = output.status === "running" ? BACKGROUND_INSTRUCTION : ShellResult.notice(output, timeout)
  return [output.output || ShellResult.noOutput(output.exit), ...(notice ? [notice] : [])]
}

const toolResult = (output: Output, timeout?: number, structured = output) => {
  return {
    output: {
      ...Struct.omit(structured, ["exit", "status", "timeout"]),
      exitCode: structured.exit ?? null,
    },
    content: resultMessages(output, timeout).map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata: {
      status: output.status,
      ...ShellResult.metadata(output),
      ...(output.shellID !== undefined ? { shellID: output.shellID } : {}),
      ...(output.pid !== undefined ? { pid: output.pid } : {}),
    },
  }
}

// The error a Code Mode or automation call throws once its timeout stopped the command.
// Only codemode_shell_timeout caps the timeout, so only then does the message name the maximum.
const timedOut = (command: string, timeout: number, output: Output, capped: boolean) => {
  const shown = shownCommand(command)
  return [
    !capped
      ? `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout. If it needs longer, pass a larger timeout.`
      : timeout >= CODEMODE_MAX_TIMEOUT_MS
        ? `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout, the maximum.`
        : `\`${shown}\` was stopped at its ${timeout / 1_000}-second timeout. If it needs longer, pass a larger timeout (max ${CODEMODE_MAX_TIMEOUT_MS}).`,
    output.output ? `Output so far:\n${output.output.replace(/\n$/, "")}` : "It printed nothing.",
    ...(output.fullOutputPath ? [`Full output: ${output.fullOutputPath}`] : []),
  ].join("\n\n")
}

// The first line of a command, truncated, as the notices quote it.
const shownCommand = (command: string) => {
  const line = command.trim().split("\n")[0] ?? ""
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

// What the session hears when a command goes quiet: the command, its shell ID, how long it has been
// silent, and where its output so far lives, so the agent can act instead of waiting on nothing.
const stallText = (info: ShellSchema.Info, silentMs: number) => {
  const minutes = Math.max(1, Math.round(silentMs / 60_000))
  return [
    `The background command \`${shownCommand(info.command)}\` (shell ID: ${info.id}) has produced no output for ${minutes} minutes. It is still running.`,
    `Read its output file at ${info.file} to see what it has printed so far, then decide: keep waiting, stop the command, or act on what it printed. If it is stuck, stop it and report the output so far instead of waiting for it.`,
  ].join("\n\n")
}

const loopText = (info: ShellSchema.Info, line: string, count: number, distinct: number) => {
  const shownLine = line.length > 80 ? `${line.slice(0, 80)}…` : line
  const what =
    distinct <= 1
      ? `repeated the same output line ${count} times: \`${shownLine}\``
      : `repeated the same ${distinct} output lines over and over, ending with \`${shownLine}\``
  return [
    `The background command \`${shownCommand(info.command)}\` (shell ID: ${info.id}) has ${what}. It is still running.`,
    `Read its output file at ${info.file} to see the context, then decide: stop the command if it is stuck, or act on what it printed.`,
  ].join("\n\n")
}

const promptText = (info: ShellSchema.Info, silentMs: number) => {
  const minutes = Math.max(1, Math.round(silentMs / 60_000))
  return [
    `The background command \`${shownCommand(info.command)}\` (shell ID: ${info.id}) has ended and its shell is sitting at an interactive prompt, silent for ${minutes} minutes. No input is coming, so nothing more will run there.`,
    `Read its output file at ${info.file} to see what ran, then stop the shell and act on the result.`,
  ].join("\n\n")
}

const expectText = (info: ShellSchema.Info, ranMs: number, expectMs: number) => {
  const ran = Math.max(1, Math.round(ranMs / 60_000))
  const expected = Math.max(1, Math.round(expectMs / 60_000))
  return [
    `The background command \`${shownCommand(info.command)}\` (shell ID: ${info.id}) has been running for ${ran} minutes, about twice the ${expected} minutes you expected. It is still running.`,
    `Read its output file at ${info.file} to check its progress, then decide: keep waiting, stop the command, or act on what it printed.`,
  ].join("\n\n")
}

// The silence that makes a running command stall-worthy. A command that has grown on at least three
// sweeps is judged against its own cadence: ten times the median gap between its growth, floored by
// the minimum silence and capped by the threshold. A quiet command keeps the full threshold.
export const effectiveStallThreshold = (growth: number[], threshold: number, minSilence: number): number => {
  if (growth.length < 3) return threshold
  const gaps = growth.slice(1).map((t, i) => t - growth[i])
  gaps.sort((a, b) => a - b)
  const cadence = gaps[gaps.length >> 1]
  return Math.min(threshold, Math.max(minSilence, STALL_CADENCE_FACTOR * cadence))
}

// A shell prompt left as the last line: the command ended (or never started) and the shell is now
// waiting for input that will never arrive, as when a script is piped into a remote shell.
const isPromptLine = (line: string) =>
  /^\s*PS \S.*>$/u.test(line) || /^\S+@\S+:[^>]*\$$/u.test(line) || /^\s*[A-Za-z]:\\.*>$/u.test(line)

// The tail's line profile: the last non-empty line and how many times it repeats at the end, plus the
// total and distinct line counts and an order-independent signature of the line set. A loop is not only
// one line repeated; it is also a multi-line block (a repeating error, a spinner) whose distinct lines
// stay few, which the last-line count alone cannot see.
const outputTail = (text: string) => {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  if (lines.length === 0)
    return { lastLine: undefined as string | undefined, repeat: 0, totalLines: 0, distinctLines: 0, sig: "" }
  const last = lines[lines.length - 1]
  let repeat = 0
  for (let i = lines.length - 1; i >= 0 && lines[i] === last; i--) repeat++
  const distinct = [...new Set(lines)]
  const sig = distinct.sort().join("\n")
  return { lastLine: last, repeat, totalLines: lines.length, distinctLines: distinct.length, sig }
}

const STALL_TAIL_BYTES = 8192
const LOOP_REPEAT = 25
// A tail of at least LOOP_REPEAT lines drawn from this few distinct lines is a repeating block, not real progress.
const LOOP_DISTINCT_MAX = 4

// What one running command's sweep keeps: output size, when it last grew, when the sweep first saw it,
// its recent growth times, and which of this episode's notices already went out. New output resets
// the episode. The first-saw time stands in for the start time, within one sweep interval of it.
type StallBaseline = {
  size: number
  lastGrowth: number
  seenAt: number
  notified: boolean
  growth: number[]
  loopNotified: boolean
  // The signature of the line set a loop notice was sent for; the episode stays open while the tail's
  // distinct lines are still that same set, so a multi-line block loop is reported once, not every sweep.
  loopSig: string | undefined
  promptNotified: boolean
  expectNotified: boolean
}

// Wakes the session that started a command when it needs attention: its output stops growing, it
// repeats the same line, its shell sits at an interactive prompt, or it runs past twice its expected
// duration. One notice per check per episode; new output resets it. Module-level, like the notify
// function, so the session module's self-referential Handle type resolves outside the plugin's own inference.
const stallSweep = (
  flags: Flag.Interface,
  config: Config.Interface,
  shell: Shell.Interface,
  sessions: Pick<Session.Interface, "synthetic">,
  baselines: Map<string, StallBaseline>,
): Effect.Effect<void, never, never> =>
  Effect.gen(function* () {
    if (!(yield* flags.enabled("shell_stall"))) return
    const configured = Config.latest(yield* config.entries(), "experimental")?.shell_stall_timeout
    const threshold = Duration.toMillis(configured ?? (yield* StallThreshold))
    const minSilence = Duration.toMillis(yield* StallMinSilence)
    const now = yield* Clock.currentTimeMillis
    const running = yield* shell.list()
    const seen = new Set<string>()
    const wake = (info: ShellSchema.Info, sessionID: SessionSchema.ID, text: string, metadata: Record<string, unknown>) =>
      sessions
        .synthetic({ sessionID, description: info.command, text, metadata })
        // A gone session or a lifecycle race (deletion, revert, compaction) just ends this notice; neither stops the
        // sweep, which runs on a schedule for the life of the process.
        .pipe(
          Effect.catchTag("Session.NotFoundError", () => Effect.void),
          Effect.catchTag("Session.SyntheticConflictError", () => Effect.void),
          Effect.map(() => undefined),
        )
    // Watches every running shell, foreground and background, matching the pre-existing stall sweep. A foreground
    // command's notice is enqueued while the model is blocked on the call, so it is delivered once that call returns.
    for (const info of running) {
      const sessionID = info.metadata.sessionID
      if (typeof sessionID !== "string" || !Schema.is(SessionSchema.ID)(sessionID)) continue
      // A persistent shell is a daemon: silence is expected, so it is never told to check in.
      if (ShellPersistent.isMarked(info.metadata)) continue
      seen.add(info.id)
      const output = yield* shell.output(info.id, { cursor: 0, limit: 0 }).pipe(Effect.orElseSucceed(() => undefined))
      if (output === undefined) continue
      // Reassigned as the sweep updates it: the stall, loop, and prompt checks below read the fields the growth
      // and loop-episode updates just wrote (lastGrowth, notified, growth, loopNotified), so the value threads
      // through the function instead of being rebuilt at each `baselines.set`.
      let baseline = baselines.get(info.id)
      if (baseline === undefined) {
        baselines.set(info.id, {
          size: output.size,
          lastGrowth: now,
          seenAt: now,
          notified: false,
          growth: [now],
          loopNotified: false,
          loopSig: undefined,
          promptNotified: false,
          expectNotified: false,
        })
        continue
      }
      if (output.size > baseline.size) {
        baseline = {
          size: output.size,
          lastGrowth: now,
          seenAt: baseline.seenAt,
          notified: false,
          growth: [...baseline.growth, now].slice(-8),
          // A repeating block whose line set is unchanged keeps its loop episode open; only new lines close it.
          loopNotified: baseline.loopNotified,
          loopSig: baseline.loopSig,
          promptNotified: false,
          expectNotified: baseline.expectNotified,
        }
        baselines.set(info.id, baseline)
      }
      const silent = now - baseline.lastGrowth
      const tail = yield* shell
        .output(info.id, { cursor: Math.max(0, output.size - STALL_TAIL_BYTES), limit: STALL_TAIL_BYTES })
        .pipe(Effect.orElseSucceed(() => undefined))
      const tailInfo = tail === undefined ? undefined : outputTail(tail.output)
      if (tailInfo?.lastLine !== undefined) {
        // The loop episode closes only when the tail's line set changes, so an ongoing loop (including a
        // multi-line block whose last line keeps alternating) is reported once, not every sweep.
        if (baseline.loopNotified && tailInfo.sig !== baseline.loopSig) {
          baseline = { ...baseline, loopNotified: false, loopSig: undefined }
          baselines.set(info.id, baseline)
        }
        // A loop is a small set of lines repeating through the tail: one line 25 times, or a multi-line
        // block (a repeating error, a spinner) whose distinct lines stay few. A long single line that
        // fills the tail is a loop too, since it can never reach 25 copies in 8192 bytes; the `(length + 1)`
        // allowance covers the partial copy at the tail's start.
        const looped =
          (tailInfo.totalLines >= LOOP_REPEAT && tailInfo.distinctLines <= LOOP_DISTINCT_MAX) ||
          (tailInfo.repeat > 1 &&
            tailInfo.repeat * (tailInfo.lastLine.length + 1) >= STALL_TAIL_BYTES - (tailInfo.lastLine.length + 1))
        // A loop or a prompt already told about this episode; the plain stall notice would repeat it.
        if (looped && !baseline.loopNotified) {
          baseline = { ...baseline, loopNotified: true, loopSig: tailInfo.sig, notified: true }
          baselines.set(info.id, baseline)
          yield* wake(
            info,
            sessionID,
            loopText(info, tailInfo.lastLine, tailInfo.repeat, tailInfo.distinctLines),
            { source: "shell", shellID: info.id, state: "loop", repeats: tailInfo.repeat, distinct: tailInfo.distinctLines },
          )
          continue
        }
        if (isPromptLine(tailInfo.lastLine) && silent >= minSilence && !baseline.promptNotified) {
          baselines.set(info.id, { ...baseline, promptNotified: true, notified: true })
          yield* wake(
            info,
            sessionID,
            promptText(info, silent),
            { source: "shell", shellID: info.id, state: "prompt-idle", silentMs: silent },
          )
          continue
        }
      }
      const expectMs = typeof info.metadata.expectMs === "number" ? info.metadata.expectMs : undefined
      const ran = now - baseline.seenAt
      if (expectMs !== undefined && !baseline.expectNotified && ran >= 2 * expectMs) {
        baselines.set(info.id, { ...baseline, expectNotified: true })
        yield* wake(
          info,
          sessionID,
          expectText(info, ran, expectMs),
          { source: "shell", shellID: info.id, state: "over-expected", ranMs: ran, expectMs },
        )
      }
      if (silent >= effectiveStallThreshold(baseline.growth, threshold, minSilence) && !baseline.notified) {
        baselines.set(info.id, { ...baseline, notified: true })
        yield* wake(
          info,
          sessionID,
          stallText(info, silent),
          { source: "shell", shellID: info.id, state: "stalled", silentMinutes: Math.round(silent / 60_000) },
        )
      }
    }
    for (const id of [...baselines.keys()]) if (!seen.has(id)) baselines.delete(id)
  })

const wallTimeSeconds = (time: ShellSchema.Time, end: number) => Math.max(0, end - time.started) / 1_000

const backgroundText = (info: ShellSchema.Info, timeout?: number) =>
  [
    `Command moved to the background (shell ID: ${info.id}).`,
    ...(info.pid === undefined ? [] : [`PID: ${info.pid}`]),
    `Output is streaming to: ${info.file}`,
    ...(timeout === undefined
      ? []
      : [
          "",
          `The command did not finish within its timeout of ${timeout / 1_000} seconds and was moved to the background. Do not start another copy while it is running.`,
        ]),
  ].join("\n")

const backgroundResult = (info: ShellSchema.Info, now: number, timeout?: number) => ({
  output: backgroundText(info, timeout),
  wallTimeSeconds: wallTimeSeconds(info.time, now),
  shellID: info.id,
  fullOutputPath: info.file,
  ...(info.pid === undefined ? {} : { pid: info.pid }),
  truncated: false,
  status: "running" as const,
})

// Tells the session how a background command ended, once its job settles.
const notify = Effect.fnUntraced(function* (
  sessions: Pick<Session.Interface, "synthetic">,
  jobs: Job.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly id: string
    readonly shellID: string
    readonly command: string
    readonly settled: Deferred.Deferred<Output>
    readonly worker?: boolean
    readonly isClosed?: () => Effect.Effect<boolean>
    readonly release: Effect.Effect<void>
  },
) {
  const info = (yield* jobs.wait({ id: input.id })).info
  if (!info || info.status === "running") return
  // Worker teardown (`cancelSession`) cancels jobs without emitting cancel notices.
  if (input.worker && info.status === "cancelled" && !(yield* jobs.isCancelled(input.id))) return
  if (
    CodeModeAgents.isStopping(input.sessionID) ||
    (input.worker && !CodeModeAgents.isOpenWorker(input.sessionID)) ||
    (input.isClosed !== undefined && (yield* input.isClosed()))
  ) {
    if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
    return yield* input.release
  }
  const output = info.status === "completed" ? yield* Deferred.await(input.settled) : undefined
  const text = output ? (info.output ?? "") : info.status === "error" ? (info.error ?? "Command failed") : "Cancelled"
  // A session deleted while its command ran has no one left to tell.
  yield* sessions
    .synthetic({
      ...(info.notificationID ? { id: info.notificationID } : {}),
      sessionID: input.sessionID,
      description: input.command,
      ...(input.worker ? { resume: false } : {}),
      ...ShellResult.notification({
        jobID: input.id,
        shellID: input.shellID,
        command: input.command,
        state: info.status,
        text,
        output,
      }),
    })
    .pipe(Effect.catchTag("Session.NotFoundError", () => Effect.void))
  if (info.notificationID) yield* jobs.completeBackground(info.notificationID)
  // The session has the result, so the shell no longer needs to outlive the exited cap.
  yield* input.release
})

// Waits for the command to end and reads what it printed.
const finished = Effect.fnUntraced(function* (
  shell: Shell.Interface,
  info: ShellSchema.Info,
  options?: Shell.ResultOptions,
) {
  const result = yield* shell.result(info, options)
  if (!result.capture) return yield* new Shell.NotFoundError({ id: info.id })
  const completed = result.info.time.completed ?? (yield* Clock.currentTimeMillis)
  return {
    ...ShellResult.output(result),
    status: "completed" as const,
    wallTimeSeconds: wallTimeSeconds(result.info.time, completed),
    ...(result.capture.truncated ? { fullOutputPath: result.info.file } : {}),
  }
})

// The job that waits on a command for its call (or its session, once backgrounded).
const startJob = Effect.fnUntraced(function* (
  jobs: Job.Interface,
  shell: Shell.Interface,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly info: ShellSchema.Info
    readonly background?: boolean
    readonly notificationID?: SessionMessage.ID
    readonly timeout?: () => number
  },
) {
  const info = input.info
  const persistent = ShellPersistent.isMarked(info.metadata)
  const settled = yield* Deferred.make<Output>()
  // Once the job is gone nothing waits on the result, so the shell need not stay retained.
  const releasing = shell.release(info.id).pipe(Effect.ignore)
  const job = yield* jobs.start({
    // CodeMode children share a tool-call ID, but each shell must own its job.
    id: info.id,
    type: name,
    title: info.command,
    metadata: {
      sessionID: input.sessionID,
      shellID: info.id,
      ...(persistent ? ShellPersistent.marked : {}),
    },
    recovery: {
      kind: "shell",
      sessionID: input.sessionID,
      shellID: info.id,
      command: info.command,
      ...(persistent ? ShellPersistent.marked : {}),
    },
    ...(input.notificationID ? { notificationID: input.notificationID } : {}),
    background: input.background,
    run: finished(shell, info).pipe(
      Effect.tap((output) => Deferred.succeed(settled, output)),
      Effect.map((output) => resultMessages(output, input.timeout?.()).join("\n\n")),
      // Interrupting the job (its registry closing) stops the command too, unless the server is handing this daemon
      // command over: then it keeps running for the next server, which still needs its result.
      Effect.onInterrupt(() =>
        shell.handoffPrepared(info.id)
          ? Effect.void
          : shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.andThen(releasing)),
      ),
    ),
    // Cancelling the job stops the command, keeping it and its output file. Its retained flag goes with the result.
    cancel: shell.stop(info.id, "killed").pipe(Effect.ignore, Effect.andThen(releasing)),
  })
  return { job, settled }
})

/** The tool result of a call whose command moved to the background. */
export const backgroundToolResult = (info: ShellSchema.Info) => {
  // Narrowed to what a backgrounded command reports, so it can be published as is.
  const metadata = {
    shellID: info.id,
    status: "running" as const,
    truncated: false,
    ...(info.pid === undefined ? {} : { pid: info.pid }),
  }
  return {
    content: [backgroundText(info), BACKGROUND_INSTRUCTION].map((text) => ({
      type: "text" as const,
      text,
    })),
    metadata,
  }
}

// Shells this process has already reattached per Job.Service, so reconnect and the boot sweep cannot both
// register a watcher for the same shell (concurrently or after it settled).
const reattached = new WeakMap<Job.Interface, Set<ShellSchema.ID>>()

/**
 * Watches a command taken over from a previous server as a background job of its session, and notifies the
 * session when it finishes, as for a command the model ran in the background. A finished command's notice is
 * admitted before this returns.
 */
export const reattach = Effect.fnUntraced(function* (input: {
  readonly shell: Shell.Interface
  readonly jobs: Job.Interface
  readonly sessions: Pick<Session.Interface, "synthetic">
  readonly sessionID: SessionSchema.ID
  readonly info: ShellSchema.Info
  // The job's existing durable row, if the previous server had backgrounded it.
  readonly notificationID?: SessionMessage.ID
}) {
  const ids = reattached.get(input.jobs) ?? new Set<ShellSchema.ID>()
  if (!reattached.has(input.jobs)) reattached.set(input.jobs, ids)
  if (ids.has(input.info.id)) return
  ids.add(input.info.id)
  if ((yield* input.jobs.get(input.info.id)) !== undefined) return
  const { job, settled } = yield* startJob(input.jobs, input.shell, { ...input, background: true }).pipe(
    Effect.tapCause(() => Effect.sync(() => ids.delete(input.info.id))),
  )
  const notifying = notify(input.sessions, input.jobs, {
    release: input.shell.release(input.info.id).pipe(Effect.ignore),
    sessionID: input.sessionID,
    id: job.id,
    shellID: input.info.id,
    command: input.info.command,
    settled,
  })
  const current = yield* input.shell.get(input.info.id).pipe(Effect.option)
  if (Option.isSome(current) && current.value.status !== "running")
    return yield* notifying.pipe(
      Effect.catch((error) =>
        Effect.logWarning("failed to report a recovered shell command", { id: input.info.id, error }),
      ),
    )
  yield* input.shell.watch(notifying)
})

export const Plugin = {
  id: "opencode.tool.shell",
  effect: Effect.fn("ShellTool.Plugin")(function* (ctx: PluginContext) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const jobs = yield* Job.Service
    const access = yield* FileAccess.Service
    const currentWorkingDirectory = yield* Environment.workingDirectoryResolver
    const shell = yield* Shell.Service
    const shellSelect = yield* ShellSelect.Service
    const compatibleShell = shellSelect.resolve({ priority: "compat" })
    const permission = yield* Permission.Service
    const flags = yield* Flag.Service
    const ripgrep = yield* RipgrepBinary.Service
    const config = yield* Config.Service
    const environments = yield* Environments.Service

    const isPairedMachine = (target: FileAccess.Target) =>
      target.machine !== undefined && !Workspace.isID(target.machine)

    const validateWorkdir = (target: FileAccess.Target) =>
      Environment.typeFollowing(target.environment.files, target.absolute).pipe(
        Effect.catchTag("Environment.NotFound", () =>
          Effect.fail(
            new Error(
              target.machine === undefined
                ? `Working directory does not exist: ${target.absolute}`
                : `Working directory does not exist on ${target.machine}: ${target.absolute}`,
            ),
          ),
        ),
        Effect.flatMap((workdir) =>
          workdir === "directory"
            ? Effect.void
            : Effect.fail(new Error(`Working directory is not a directory: ${target.absolute}`)),
        ),
      )

    const prepare = Effect.fn("ShellTool.prepare")(function* (
      invocation: ShellCreateBefore,
      context: Tool.Context,
      requested: { readonly cwd: string; readonly target: FileAccess.Target },
    ) {
      const workingDirectory = yield* currentWorkingDirectory
      // Resolved before the hooks ran; only a hook that moved the working directory needs it resolved again. It always
      // resolves from a base, so a moved path is a plain path on the machine the command was asked for.
      const target =
        invocation.cwd === requested.cwd
          ? requested.target
          : yield* access.resolve({
              path: invocation.cwd,
              base:
                requested.target.environment.id === workingDirectory.environment.id
                  ? workingDirectory
                  : requested.target,
              kind: "directory",
            })
      invocation.cwd = target.absolute
      const timeout = invocation.timeout
      const requests = yield* ShellPermissions.requests(access, {
        command: invocation.command,
        program: invocation.shell,
        target,
        policy: Effect.gen(function* () {
          const session = yield* sessions.get(context.sessionID)
          const agent = yield* agents.resolve(context.agent)
          return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
        }),
      })
      yield* Effect.forEach(
        requests,
        (request) => permission.assert({ ...request, ...Permission.invocation(context) }),
        { discard: true },
      )
      // Local and workspace targets validate the directory upfront so a missing cwd fails before spawning.
      // Paired machines skip the upfront stat RPC (saving 1 full wire RTT per shell call) because the worker
      // validates cwd on spawn; we stat only on spawn failure to report the exact directory error.
      if (!isPairedMachine(target)) yield* validateWorkdir(target)
      return { timeout, target }
    })

    // Not in this Location's scope: a daemon command outlives a Location that closes while the server runs, and
    // its session must still hear how it ended.
    const notifyWhenDone = (
      sessionID: SessionSchema.ID,
      id: string,
      shellID: ShellSchema.ID,
      command: string,
      settled: Deferred.Deferred<Output>,
    ) =>
      shell.watch(
        notify(sessions, jobs, {
          release: shell.release(shellID).pipe(Effect.ignore),
          sessionID,
          id,
          shellID,
          command,
          settled,
          worker: CodeModeAgents.isOpenWorker(sessionID),
          isClosed: () =>
            sessions.get(sessionID).pipe(
              Effect.map((session) => CodeModeAgents.isClosedWorker(session.id, session.metadata)),
              Effect.orElseSucceed(() => false),
            ),
        }),
      )

    // Stops the command of a call the user asked to stop, and fails the call with the output so far. The command
    // stays observable, output file included.
    const cancelled = Effect.fnUntraced(function* (info: ShellSchema.Info, jobID: string) {
      yield* shell.stop(info.id, "killed").pipe(Effect.ignore)
      // The stop escalates to SIGKILL on its own; the session does not wait for that to settle the call.
      const result = yield* shell.result(info, { wait: INTERRUPT_WAIT })
      // The stopped job settles from the same exit; this only releases it.
      yield* jobs.cancel(jobID)
      const stopped = ShellResult.interrupted(result)
      return yield* new ToolFailure({
        message: stopped.message,
        // The notice ends the message; renderers show what precedes it as the output, like a finished call's.
        metadata: {
          interrupted: true,
          truncated: result.capture?.truncated ?? false,
          shellID: info.id,
          notice: stopped.notice,
        },
      })
    })

    // The calls started in this process, by shell ID: what `wait` and `cancel` need that JSON cannot hold. A call
    // waited on after a resume in another process finds nothing here and reconnects to its shell by ID.
    const running = new Map<
      string,
      {
        readonly info: ShellSchema.Info
        readonly stopped: Deferred.Deferred<void>
        readonly listener: Fiber.Fiber<unknown> | undefined
        readonly started:
          | { readonly job: { readonly id: string }; readonly settled: Deferred.Deferred<Output> }
          | undefined
        // The timeout the result reports: a before hook may change it, and backgrounding clears it.
        readonly timeout: { value: number }
      }
    >()
    const release = (shellID: string) =>
      Effect.suspend(() => {
        const entry = running.get(shellID)
        running.delete(shellID)
        return entry?.listener ? Fiber.interrupt(entry.listener) : Effect.void
      })

    // Spawns the command: everything decided once for the call is in the data it returns.
    const start = (input: StartInput, context: Tool.Context) => {
      const state = flags.current()
      if (state.subagent_join.enabled && context.automation !== undefined && ShellPersistent.isMarked(input))
        return Effect.fail(new ToolFailure({ message: "Persistent shells cannot be started inside automations." }))
      const persistent = state.subagent_join.enabled && ShellPersistent.isMarked(input)
      // Code Mode input has no background parameter; persistent implies background on both surfaces.
      const background = ("background" in input && input.background === true) || persistent
      // A background command's timeout stops it, and so does a Code Mode command's: only the script's own timeout
      // moves the script, with the command, to the background. Without codemode_shell_timeout a Code Mode command
      // runs until it exits, or until an automation's time limit stops the program.
      const stops = background || context.codemode === true
      const codeModeTimeout = context.codemode === true && state.codemode_shell_timeout.enabled
      // A foreground or Code Mode timeout of 0 falls back to the default, so it can't block until the command exits.
      const requested = "timeout" in input ? input.timeout : undefined
      // A persistent shell has no timeout: the before hook below clamps it after plugin hooks run.
      const timeout = codeModeTimeout
        ? Math.min(requested || CODEMODE_TIMEOUT_MS, CODEMODE_MAX_TIMEOUT_MS)
        : stops
          ? (requested ?? 0)
          : Math.min(requested || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS)
      const finalTimeout = { value: timeout }
      // An automation's code has nobody to hear how a backgrounded command ends. There a timeout stops the command
      // and fails the call, and the command gets no job the session could move to the background or be told about.
      const timeoutBackgrounds = !stops && context.automation === undefined
      // The data, as soon as the command exists: an interrupt delivered as start returns would otherwise leave the
      // command running with nothing to wait on or cancel it.
      let data: Data | undefined
      // Uninterruptible from spawning to returning the data, so an interrupt cannot orphan a started command.
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Listens for the user's stop for the whole call, starting before the command does, so a stop always
          // reaches this tool through `cancel` instead of interrupting it, even while the command starts.
          const stopped = yield* Deferred.make<void>()
          const listener = context.cancel
            ? yield* context.cancel.pipe(
                Effect.andThen(Deferred.succeed(stopped, undefined)),
                Effect.interruptible,
                Effect.forkChild({ startImmediately: true }),
              )
            : undefined
          // Raced against the slow work that precedes the command, so a stop then ends the call at once.
          const stoppedBeforeStart = Deferred.await(stopped).pipe(
            Effect.andThen(
              Effect.fail(new ToolFailure({ message: "Command interrupted by the user before it started." })),
            ),
          )
          return yield* Effect.gen(function* () {
            const workingDirectory = yield* currentWorkingDirectory
            // The same default `Shell.create` gives the hooks, so `prepare` can tell whether one moved it.
            const cwd = input.workdir ?? workingDirectory.absolute
            const target = yield* restore(
              Effect.raceFirst(
                access.resolve({
                  path: cwd,
                  base: input.workdir === undefined ? workingDirectory : undefined,
                  kind: "directory",
                }),
                stoppedBeforeStart,
              ),
            )
            // The rg the grep and glob tools use, if already there; the shell never downloads it.
            const rg = target.environment.local ? yield* ripgrep.installed : undefined
            const preparedTarget: { value: FileAccess.Target | undefined } = { value: undefined }
            const info = yield* shell.create(
              {
                command: input.command,
                cwd,
                // The environment a command runs in is settled from the requested working directory, before
                // hooks run. A hook may move the directory; today that cannot change the environment.
                environment: target.environment,
                timeout,
                shell: yield* compatibleShell,
                // The call in the transcript that started the command, so clients can tell whose it is.
                metadata: {
                  sessionID: context.sessionID,
                  callID: (yield* CodeModeTool.Parent) ?? context.id,
                  ...(background ? { background: true } : {}),
                  ...(persistent ? ShellPersistent.marked : {}),
                  ...(typeof input.expect === "number" ? { expectMs: input.expect } : {}),
                },
                waited: timeoutBackgrounds,
                // Keep the finished shell until the call settles (across a restart or for a Code Mode re-read).
                ...(state.full_codemode.enabled || context.codemode === true ? { retain: true } : {}),
                toolCall: {
                  sessionID: context.sessionID,
                  assistantMessageID: context.messageID,
                  callID: context.id,
                },
              },
              (invocation) =>
                Effect.gen(function* () {
                  invocation.env.AGENT = "1"
                  invocation.env.OPENCODE = "1"
                  invocation.env.AI_AGENT ||= "opencode"
                  invocation.env.OPENCODE_SESSION_ID = context.sessionID
                  // Appended, so an rg already on the user's PATH still wins, as it does for the search tools.
                  if (rg) {
                    const key = Object.keys(invocation.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH"
                    invocation.env[key] = [invocation.env[key], path.dirname(rg)].filter(Boolean).join(path.delimiter)
                  }
                  // Asking for permission can take a while; a stop then ends the call before any command starts.
                  const prepared = yield* restore(
                    Effect.raceFirst(prepare(invocation, context, { cwd, target }), stoppedBeforeStart),
                  )
                  const final = persistent ? 0 : prepared.timeout
                  finalTimeout.value = final
                  preparedTarget.value = prepared.target
                  // A persistent shell has no timeout, and a direct foreground timeout moves the command to the
                  // background instead of stopping it. Set after the hooks so one that changed timeout cannot arm
                  // a timer.
                  invocation.timeout = timeoutBackgrounds ? 0 : final
                }),
            ).pipe(
              Effect.catchTag("AppProcessError", (error) => {
                const remote = preparedTarget.value
                const cause = PlatformError.isPlatformError(error.cause) ? error.cause.reason.cause : error.cause
                if (
                  remote === undefined ||
                  !isPairedMachine(remote) ||
                  cause instanceof Machine.NotSent ||
                  cause instanceof Machine.Unknown
                )
                  return Effect.fail(error)
                return restore(Effect.raceFirst(validateWorkdir(remote), stoppedBeforeStart)).pipe(
                  Effect.catchTag("Environment.Failed", () => Effect.fail(error)),
                  Effect.andThen(Effect.fail(error)),
                )
              }),
            )
            // Until start returns its data nothing else can release the shell, so a failure here stops it.
            const started = yield* Effect.gen(function* () {
              yield* context.progress({ shellID: info.id })
              return context.automation === undefined
                ? yield* startJob(jobs, shell, {
                    sessionID: context.sessionID,
                    info,
                    background: persistent,
                    timeout: () => finalTimeout.value,
                  })
                : undefined
            }).pipe(
              Effect.onError(() =>
                shell
                  .release(info.id)
                  .pipe(Effect.ignore, Effect.andThen(shell.stop(info.id, "killed").pipe(Effect.ignore))),
              ),
            )
            running.set(info.id, { info, stopped, listener, started, timeout: finalTimeout })
            data = {
              shellID: info.id,
              command: input.command,
              timeout: finalTimeout.value,
              background,
              ...(persistent ? ShellPersistent.marked : {}),
              automation: context.automation !== undefined,
              timeoutBackgrounds,
            }
            return data
          }).pipe(Effect.onError(() => (listener ? Fiber.interrupt(listener) : Effect.void)))
        }),
      ).pipe(
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${input.command}`)),
        Effect.onExit((exit) => (data === undefined || Exit.isSuccess(exit) ? Effect.void : cancel(data))),
      )
    }

    type Settled = { readonly model: Output; readonly structured: Output }
    const unexpanded = (model: Output): Settled => ({ model, structured: model })

    // Keep model-facing content/metadata at the default ToolOutput cap, and only re-read up to CODEMODE_MAX_BYTES
    // for the structured output returned to a Code Mode script when that snapshot was truncated.
    const resolveOutput = (info: ShellSchema.Info, model: Output, codeMode: boolean): Effect.Effect<Settled> =>
      (!codeMode || !model.truncated || ("timeout" in model && model.timeout)
        ? Effect.succeed(model)
        : finished(shell, info, { maxBytes: CODEMODE_MAX_BYTES, maxLines: null }).pipe(
            Effect.orElseSucceed(() => model),
          )
      ).pipe(
        Effect.map((structured) => ({ model, structured })),
        Effect.ensuring(shell.release(info.id).pipe(Effect.ignore)),
      )

    // Settles the call: in the process that started it through its job, or after a resume by its shell ID.
    const wait = (data: Data, context: Tool.Context) =>
      Effect.gen(function* () {
        const entry = running.get(data.shellID)
        const timeout = entry?.timeout ?? { value: data.timeout }
        const settled = yield* (
          entry === undefined ? reconnect(data, context) : settle(data, entry, context, timeout)
        ).pipe(Effect.ensuring(release(data.shellID)))
        // A Code Mode or automation command its timeout stopped fails the call; the script may catch it.
        if ((context.codemode === true || data.automation) && "timeout" in settled.model && settled.model.timeout)
          return yield* new ToolFailure({
            message: timedOut(
              data.command,
              timeout.value,
              settled.model,
              context.codemode === true && flags.current().codemode_shell_timeout.enabled,
            ),
          })
        return toolResult(settled.model, timeout.value, settled.structured)
      }).pipe(
        // Shell spans, including the job that waits for a backgrounded command, name the call that started them.
        Effect.annotateSpans({
          "gen_ai.tool.call.id": context.id,
          ...(data.background ? { "opencode.shell.background": true } : {}),
        }),
        Effect.mapError(toolFailure(`Unable to execute command: ${data.command}`)),
      )

    const settle = (
      data: Data,
      entry: NonNullable<ReturnType<typeof running.get>>,
      context: Tool.Context,
      finalTimeout: { value: number },
    ) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const { info, stopped, started } = entry
          if (started === undefined) {
            const model = yield* restore(finished(shell, info))
            return yield* restore(resolveOutput(info, model, context.codemode === true))
          }
          const { job, settled } = started
          // Stopped while the command was starting: stop it now.
          if (yield* Deferred.isDone(stopped)) return yield* cancelled(info, job.id)

          if (data.background) {
            yield* jobs.background(job.id)
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            return unexpanded(backgroundResult(info, yield* Clock.currentTimeMillis))
          }

          const waiting = jobs.block({ id: job.id, sessionID: context.sessionID })
          const blocked =
            data.timeoutBackgrounds && finalTimeout.value > 0
              ? waiting.pipe(
                  Effect.timeoutOption(finalTimeout.value),
                  Effect.flatMap((result) =>
                    Option.isSome(result)
                      ? Effect.succeed(result.value)
                      : jobs
                          .background(job.id)
                          .pipe(
                            Effect.map((info) =>
                              info ? { type: "backgrounded" as const, info, timedOut: true } : undefined,
                            ),
                          ),
                  ),
                )
              : waiting
          // A user's stop arrives through `cancel`. Any other interrupt reaches the call's `cancel` phase.
          const outcome = yield* restore(
            Effect.raceFirst(
              blocked.pipe(Effect.map((result) => ({ type: "settled" as const, result }))),
              Deferred.await(stopped).pipe(Effect.as({ type: "cancelled" as const })),
            ),
          )
          if (outcome.type === "cancelled") return yield* cancelled(info, job.id)
          const result = outcome.result
          if (result?.type === "backgrounded") {
            yield* shell.timeout(info.id, 0)
            const elapsed = "timedOut" in result ? finalTimeout.value : undefined
            finalTimeout.value = 0
            yield* notifyWhenDone(context.sessionID, job.id, info.id, info.command, settled)
            return unexpanded(backgroundResult(info, yield* Clock.currentTimeMillis, elapsed))
          }
          if (result?.info.status === "error") {
            yield* shell.release(info.id).pipe(Effect.ignore)
            return yield* Effect.fail(new Error(result.info.error ?? "Command failed"))
          }
          if (result?.info.status === "cancelled") {
            yield* shell.release(info.id).pipe(Effect.ignore)
            return yield* Effect.fail(new Error("Command cancelled"))
          }

          const model = yield* Deferred.await(settled)
          return yield* restore(resolveOutput(info, model, context.codemode === true))
        }),
      )

    // After a resume in another process: the command is found by its shell ID, still running or already exited.
    const reconnect = Effect.fnUntraced(function* (data: Data, context: Tool.Context) {
      const id = data.shellID
      if (!Schema.is(ID)(id))
        return yield* new ToolFailure({ message: `The durable shell call has an invalid shell ID: ${id}` })
      const info = yield* shell.get(id).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(
            new ToolFailure({
              message: `Shell command ${id} is no longer available. It may have been lost with the process daemon that ran it.`,
            }),
          ),
        ),
      )
      // A persistent shell is never waited on after a handoff: make sure it has a job again, then report the
      // still-running handle immediately.
      if (ShellPersistent.isMarked(data)) {
        if ((yield* jobs.get(id)) === undefined) {
          const pending = (yield* jobs.pendingBackground).find((item) => item.id === id)
          yield* reattach({
            shell,
            jobs,
            sessions,
            sessionID: context.sessionID,
            info,
            ...(pending ? { notificationID: pending.notificationID } : {}),
          })
        }
        return unexpanded(backgroundResult(info, yield* Clock.currentTimeMillis))
      }
      const model = yield* finished(shell, info).pipe(
        Effect.catchTag("Shell.NotFoundError", () =>
          Effect.fail(new ToolFailure({ message: `Shell command ${id} ended and its output is no longer available.` })),
        ),
      )
      return yield* resolveOutput(info, model, context.codemode === true)
    })

    // A real interrupt stops the command, unless the server is handing its daemon over: then the command and its job
    // keep running, and the next server takes the call over and moves the command to the background. An
    // automation's command has no job to hand over.
    const cancel = (data: Data) =>
      Effect.gen(function* () {
        yield* release(data.shellID)
        if (!Schema.is(ID)(data.shellID)) return
        // A handed-over daemon command is resumed by the next server, which still needs the finished command.
        if (!data.automation && shell.handoffPrepared(data.shellID)) return
        // The call is over without reading a result, so nothing needs the shell kept.
        yield* shell.release(data.shellID).pipe(Effect.ignore)
        if (data.automation) return yield* shell.stop(data.shellID, "killed").pipe(Effect.ignore)
        // The job is the shell's ID. Without it here, as after a resume in another process, stop the shell itself.
        const job = yield* jobs.cancel(data.shellID).pipe(Effect.orElseSucceed(() => undefined))
        if (job === undefined) yield* shell.stop(data.shellID, "killed").pipe(Effect.ignore)
      })

    // The progress checks the model armed with the `watch` tool, by watched shell ID. A slot is
    // `"reserved"` from the moment a watch passes its guard until it finishes arming, so a parallel watch
    // for the same shell is rejected while the first is still prompting for permission or running its
    // first check, instead of both arming.
    const watchers = new Map<string, Watcher | "reserved">()
    const WATCH_TIMEOUT_MS = 10_000
    const WATCH_DEFAULT_INTERVAL_MS = 90_000
    const WATCH_MAX_FAILURES = 3
    type Watcher = {
      readonly shellID: ShellSchema.ID
      readonly sessionID: SessionSchema.ID
      readonly command: string
      readonly file: string
      readonly check: string
      // The requester fields the check's permission asserts use on every tick; a tick has no tool context of its own.
      readonly invocation: Pick<Tool.Context, "sessionID" | "agent" | "messageID" | "id">
      lastState: "progress" | "done" | "failed" | "stalled" | undefined
      lastDetail: string | undefined
      failures: number
    }
    type CheckRun =
      | { readonly ok: true; readonly parsed: { readonly state: "progress" | "done" | "failed" | "stalled"; readonly detail: string } }
      | { readonly ok: false; readonly output: string; readonly timedOut?: true }

    // Whether a tick may run the check: allowed, denied by the session's policy, or unevaluable because the
    // environment or cwd it needs is gone. Only a policy denial reads as "no longer permitted".
    type CheckGate =
      | { readonly allowed: true }
      | { readonly allowed: false; readonly denied: true }
      | { readonly allowed: false; readonly denied: false; readonly message: string }

    // The first non-empty line of a check's output, as its state and detail.
    const watchParse = (output: string) => {
      const line = output.split(/\r?\n/).map((item) => item.trim()).find((item) => item.length > 0)
      if (line === undefined) return undefined
      const match = /^(progress|done|failed|stalled) (.*)$/.exec(line)
      if (match === null || match[2].trim().length === 0) return undefined
      return { state: match[1] as "progress" | "done" | "failed" | "stalled", detail: match[2].trim() }
    }

    // The check script's command, with the watched output file's path handed to it as an environment variable.
    const watchCommand = (shellName: string, file: string, check: string) =>
      /pwsh|powershell|cmd/iu.test(shellName)
        ? `$env:OPENCODE_WATCH_LOG="${file}"; ${check}`
        : `OPENCODE_WATCH_LOG="${file}" ${check}`

    // The environment the watched shell runs in, so the check can run and resolve paths there; local when the
    // field predates it.
    const environmentFor = (target: ShellSchema.Info) => environments.get(target.environment ?? Environment.localID)

    // The output file's path as it exists in the watched shell's environment. For a shell outside the Location's
    // environment the stored path is formatted `env:path`, which only resolves on this host, so the check script
    // needs the raw path that lives on the machine where the command runs.
    const watchLogPath = (target: ShellSchema.Info, env: { id: Environment.ID }) => {
      const parsed = EnvironmentPath.parse(target.file)
      return parsed !== undefined && parsed.environment === env.id ? parsed.path : target.file
    }

    // The check command's permission requests, built the same way the shell tool builds its own, so a session's
    // shell rules reach a registered check the same way they reach a direct call.
    const checkRequests = (target: ShellSchema.Info, check: string, inv: Watcher["invocation"]) =>
      Effect.gen(function* () {
        const targetEnv = yield* environmentFor(target)
        const targetDir = yield* access.resolve({
          path: target.cwd,
          // The cwd was written in the watched shell's environment, so it resolves there, not in the Location's.
          base: { absolute: AbsolutePath.make(target.cwd), environment: { id: targetEnv.id } },
          kind: "directory",
        })
        return yield* ShellPermissions.requests(access, {
          command: watchCommand(target.shell, watchLogPath(target, targetEnv), check),
          program: target.shell,
          target: targetDir,
          policy: Effect.gen(function* () {
            const session = yield* sessions.get(inv.sessionID)
            const agent = yield* agents.resolve(inv.agent)
            return Permission.Policy.fromRules(agent?.permissions ?? [], session.permissions ?? [])
          }),
        })
      })

    // Prompts for the check at arm time, where a user is present to answer, and returns the requests so the
    // caller can tell a persistent approval from a one-time one.
    const assertCheck = (target: ShellSchema.Info, check: string, inv: Watcher["invocation"]) =>
      Effect.gen(function* () {
        const requests = yield* checkRequests(target, check, inv)
        yield* Effect.forEach(
          requests,
          (request) => permission.assert({ ...request, ...Permission.invocation(inv) }),
          { discard: true },
        )
        return requests
      })

    // Whether a tick may run the check. A tick has no user to prompt, so an "ask" settles to a denial that ends the
    // watcher instead of hanging the loop on a pending permission request. A failure to resolve the environment or
    // cwd is not a denial: it reports the reason so the notice does not blame the session's policy.
    const checkAllowed = (target: ShellSchema.Info, check: string, inv: Watcher["invocation"]): Effect.Effect<CheckGate> =>
      Effect.gen(function* () {
        const requests = yield* checkRequests(target, check, inv)
        const results = yield* Effect.forEach(
          requests,
          (request) => permission.allows({ ...request, ...Permission.invocation(inv) }),
        )
        return results.every((allowed) => allowed) ? { allowed: true as const } : { allowed: false as const, denied: true as const }
      }).pipe(
        Effect.exit,
        Effect.map((exit) => {
          if (Exit.isSuccess(exit)) return exit.value
          // The failure is a reason the check could not be evaluated (the environment or cwd it needs is gone), not a
          // denial by the session's policy.
          const failure = Exit.findErrorOption(exit)
          const message = Option.isSome(failure) ? (failure.value as { message?: string }).message : undefined
          return { allowed: false as const, denied: false as const, message: message ?? "the check could not be evaluated" }
        }),
      )

    // Runs a check script once against a running shell and reads its state line. Any failure to run
    // the check counts as a failed check, so the runner itself never fails.
    const runCheck = (target: ShellSchema.Info, check: string): Effect.Effect<CheckRun, never, never> =>
      Effect.gen(function* () {
        // Runs in the watched shell's environment, so its cwd and output file resolve where the command lives.
        const targetEnv = yield* environmentFor(target)
        const info = yield* shell.create({
          command: watchCommand(target.shell, watchLogPath(target, targetEnv), check),
          cwd: target.cwd,
          timeout: WATCH_TIMEOUT_MS,
          shell: target.shell,
          environment: targetEnv,
          metadata: { sessionID: target.metadata.sessionID, watcher: true },
        })
        const result = yield* shell.result(info)
        yield* shell.release(info.id).pipe(Effect.ignore)
        const output = result.capture?.output ?? ""
        const parsed = watchParse(output)
        if (result.info.exit !== 0 || parsed === undefined)
          return { ok: false as const, output, ...(result.info.status === "timeout" ? { timedOut: true as const } : {}) }
        return { ok: true as const, parsed }
      }).pipe(
        Effect.exit,
        Effect.map((exit) => (Exit.isFailure(exit) ? { ok: false as const, output: "the check command could not be run" } : exit.value)),
      )

    const watcherText = (watcher: Watcher, state: string, detail: string) =>
      `The progress check for \`${shownCommand(watcher.command)}\` (shell ID: ${watcher.shellID}) reports ${state}: ${detail}. Read its output file at ${watcher.file} for context, and act on the result.`
    const watcherFailedText = (watcher: Watcher, output: string) =>
      `The progress check for \`${shownCommand(watcher.command)}\` (shell ID: ${watcher.shellID}) failed ${WATCH_MAX_FAILURES} checks in a row, so it is disabled. Last output: ${output.slice(0, 300) || "(none)"}. The standard stall check keeps watching the command.`
    const watcherDeniedText = (watcher: Watcher) =>
      `The progress check for \`${shownCommand(watcher.command)}\` (shell ID: ${watcher.shellID}) was disabled because its command is no longer permitted by the session. The standard stall check keeps watching the command.`
    const watcherUnavailableText = (watcher: Watcher, message: string) =>
      `The progress check for \`${shownCommand(watcher.command)}\` (shell ID: ${watcher.shellID}) was disabled because it can no longer be run: ${message}. The standard stall check keeps watching the command.`

    // Sends a watcher notice. A gone session or a lifecycle race (deletion, revert, compaction) just drops the
    // notice; neither ends the tick, so the loop keeps watching.
    const watchNotice = (watcher: Watcher, text: string, metadata: Record<string, unknown>) =>
      sessions
        .synthetic({ sessionID: watcher.sessionID, description: watcher.command, text, metadata })
        .pipe(
          Effect.catchTag("Session.NotFoundError", () => Effect.void),
          Effect.catchTag("Session.SyntheticConflictError", () => Effect.void),
          Effect.map(() => undefined),
        )

    // Frees this watcher's slot only if it is still this watcher's: a slot re-armed by a new watch belongs to that
    // watch, and deleting it would free the live watcher's slot out from under it.
    const releaseSlot = (watcher: Watcher) => {
      if (watchers.get(watcher.shellID) === watcher) watchers.delete(watcher.shellID)
    }

    const watchTick = (watcher: Watcher) =>
      Effect.gen(function* () {
        const current = yield* shell.get(watcher.shellID).pipe(Effect.option)
        if (Option.isNone(current) || current.value.status !== "running") {
          releaseSlot(watcher)
          return
        }
        // A tick has no user to prompt, so it proceeds only when the check is already permitted; an "ask" or a
        // denial ends the watcher instead of hanging the loop on a pending permission request.
        const gate = yield* checkAllowed(current.value, watcher.check, watcher.invocation)
        if (!gate.allowed) {
          releaseSlot(watcher)
          yield* watchNotice(
            watcher,
            gate.denied ? watcherDeniedText(watcher) : watcherUnavailableText(watcher, gate.message),
            { source: "shell-watcher", shellID: watcher.shellID, state: gate.denied ? "watcher-denied" : "watcher-unavailable" },
          )
          return
        }
        const run = yield* runCheck(current.value, watcher.check)
        if (!run.ok) {
          watcher.failures += 1
          if (watcher.failures < WATCH_MAX_FAILURES) return
          releaseSlot(watcher)
          yield* watchNotice(watcher, watcherFailedText(watcher, run.output), { source: "shell-watcher", shellID: watcher.shellID, state: "watcher-failed" })
          return
        }
        watcher.failures = 0
        const { state, detail } = run.parsed
        // The same state with the same detail, from the first run or an earlier tick, is not news.
        if (state === watcher.lastState && detail === watcher.lastDetail) return
        watcher.lastState = state
        watcher.lastDetail = detail
        yield* watchNotice(watcher, watcherText(watcher, state, detail), { source: "shell-watcher", shellID: watcher.shellID, state, detail })
      })

    // Ticks the check on its interval until the tick removes the watcher (the shell ended, or the check
    // was quarantined), so the loop ends with the watcher. A tick that fails still frees the slot, so the shell
    // can be re-armed.
    const watchLoop = (watcher: Watcher, interval: number) =>
      Effect.gen(function* () {
        while (true) {
          // Arming already ran the check and reported its state, so the loop waits a full interval before ticking again.
          yield* Effect.sleep(interval)
          yield* watchTick(watcher)
          if (watchers.get(watcher.shellID) !== watcher) return
        }
      }).pipe(Effect.ensuring(Effect.sync(() => releaseSlot(watcher))))

    const watchExecute = (input: typeof WatchInput.Type, context: Tool.Context) =>
      Effect.gen(function* () {
        if (!(yield* flags.enabled("shell_stall")))
          return yield* Effect.fail(new ToolFailure({ message: "Progress checking is disabled while the shell_stall flag is off." }))
        // Validated before `ID.make`, which throws on a malformed value: a bad model input is a ToolFailure, not a defect.
        if (!Schema.is(ID)(input.shellID))
          return yield* Effect.fail(new ToolFailure({ message: `Invalid shell ID: ${input.shellID}.` }))
        const target = yield* shell.get(input.shellID).pipe(
          Effect.catchTag("Shell.NotFoundError", () =>
            Effect.fail(new ToolFailure({ message: `No shell command ${input.shellID} is known to this server.` })),
          ),
        )
        if (target.status !== "running")
          return yield* Effect.fail(
            new ToolFailure({ message: `Shell command ${input.shellID} is not running (status: ${target.status}).` }),
          )
        const sessionID = target.metadata.sessionID
        if (typeof sessionID !== "string" || !Schema.is(SessionSchema.ID)(sessionID))
          return yield* Effect.fail(new ToolFailure({ message: `Shell command ${input.shellID} has no session to tell.` }))
        // One watcher per shell: a second would overwrite the slot while the first loop keeps ticking. The slot
        // is reserved the moment the guard passes, so a parallel watch is rejected while this one is still
        // prompting for permission or running its first check, instead of both arming.
        if (watchers.has(target.id))
          return yield* Effect.fail(
            new ToolFailure({ message: `A progress check is already watching shell command ${target.id}.` }),
          )
        watchers.set(target.id, "reserved")
        const arm = Effect.gen(function* () {
          yield* permission.assert({
            action: "watch",
            resources: [target.id],
            save: ["*"],
            ...Permission.invocation(context),
          })
          // Outside the runner's exit blanket on purpose: a user decline must reach the execution boundary,
          // not count as a failed check.
          const requests = yield* assertCheck(target, input.check, context)
          const first = yield* runCheck(target, input.check)
          if (!first.ok)
            return yield* Effect.fail(
              new ToolFailure({
                message: `The check script failed its first run, so it was not armed.${first.timedOut ? " It timed out after 10 seconds." : ""} Output: ${first.output.slice(0, 500) || "(none)"}`,
              }),
            )
          // A one-time "allow" does not persist as a rule, so the first tick's `allows` would read it as a denial and
          // end the watcher with "no longer permitted". Say so at arm time instead of dying on the first tick.
          const persistent = (
            yield* Effect.forEach(
              requests,
              (request) => permission.allows({ ...request, ...Permission.invocation(context) }),
            )
          ).every((allowed) => allowed)
          const interval = Math.max(1_000, input.interval ?? WATCH_DEFAULT_INTERVAL_MS)
          const watcher: Watcher = {
            shellID: target.id,
            sessionID,
            command: target.command,
            file: target.file,
            check: input.check,
            invocation: { sessionID: context.sessionID, agent: context.agent, messageID: context.messageID, id: context.id },
            // Seeded from the first run, which the tool result already reported, so the session hears it once.
            lastState: first.parsed.state,
            lastDetail: first.parsed.detail,
            failures: 0,
          }
          // Uninterruptible from registering the watcher to forking its loop, so an interrupt cannot leave the
          // slot occupied with no live loop to free it.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              watchers.set(target.id, watcher)
              yield* watchLoop(watcher, interval).pipe(Effect.forkDetach)
            }),
          )
          const shown = shownCommand(target.command)
          const oneTime = persistent
            ? ""
            : ` The check was approved for this run only, so this watcher stops after the next tick; approve it with "always" to keep watching.`
          return {
            output: `The check script reports ${first.parsed.state}: ${first.parsed.detail}. Watching \`${shown}\` (shell ID: ${target.id}) every ${interval / 1_000} seconds; you will be told when it reports done, failed, stalled, or new progress.${oneTime}`,
          }
        }).pipe(
          // A declined permission or a failed first check leaves the slot reserved; release it so the shell can
          // be watched again. A finished arm holds the real watcher, so this is a no-op on success.
          Effect.ensuring(
            Effect.sync(() => {
              if (watchers.get(target.id) === "reserved") watchers.delete(target.id)
            }),
          ),
        )
        return yield* arm
      })

    // The JSON a durable call saves; a resumed one is checked before it is trusted.
    const decodeData = Schema.decodeUnknownOption(DurableData)
    const execute = Tool.durable<StartInput, typeof StructuredOutput, Data>({
      start,
      wait: (data, context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.fail(new Tool.Error({ message: "The durable shell call has no shell ID." })),
          onSome: (data) => wait(data, context),
        }),
      cancel: (data, _context) =>
        Option.match(decodeData(data), {
          onNone: () => Effect.void,
          onSome: cancel,
        }),
    })

    // The descriptions name the selected shell, so they're rebuilt whenever it changes.
    const bus = yield* Bus.Service
    yield* bus.subscribe(ShellSelect.Event.Updated).pipe(
      Stream.runForEach(() => ctx.tool.reload()),
      Effect.forkScoped({ startImmediately: true }),
    )
    // One baseline per running command: output size, last growth, and whether this stall episode already notified.
    const stallBaselines = new Map<string, StallBaseline>()
    yield* stallSweep(flags, config, shell, sessions, stallBaselines).pipe(
      Effect.repeat(Schedule.spaced(yield* StallSweep)),
      Effect.forkScoped({ startImmediately: true }),
    )
    const runSync = Effect.runSyncWith(yield* Effect.context())
    yield* ctx.tool
      .transform((editor) => {
        // Named in both the direct and the Code Mode description, so a model knows the shell either way.
        const shellName = ShellSelect.name(runSync(compatibleShell))
        const state = flags.current()
        const codeModeTimeout = state.codemode_shell_timeout.enabled
        const join = state.subagent_join.enabled
        editor.add({
          name,
          // With full_codemode, shell is allowed in Code Mode and pinned so the catalog always lists it.
          options: state.full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description: description(shellName, true, codeModeTimeout, join),
                  input: join
                    ? codeModeTimeout
                      ? CodeModePersistentTimeoutInput
                      : CodeModePersistentInput
                    : codeModeTimeout
                      ? CodeModeTimeoutInput
                      : CodeModeInput,
                  ...(join ? {} : codeModeTimeout ? { output: CodeModeOutput } : {}),
                },
              }
            : { codemode: false },
          description: description(shellName, false, false, join),
          input: join ? input(state.shell_stall.enabled, true) : input(state.shell_stall.enabled),
          output: StructuredOutput,
          execute,
        })
        // The model's own progress check for a running background command: a script it writes, proven by a
        // first run, then run on an interval and reported back to the session.
        if (state.shell_stall.enabled)
          editor.add({
            name: "watch",
            description:
              "Register a progress check for a running background shell command. You write the check script; it is run once immediately to prove it works, then every interval, and its result is reported to this session. Use it for long commands whose output does not say what progress means.",
            input: WatchInput,
            output: Schema.String,
            options: { codemode: false },
            // The blanket converts the expected typed errors; a permission decline dies beneath it, as it must.
            execute: (input: typeof WatchInput.Type, context: Tool.Context) =>
              watchExecute(input, context).pipe(Effect.mapError(toolFailure(`Unable to watch ${input.shellID}`))),
          })
      })
      .pipe(Effect.orDie)
  }),
}
