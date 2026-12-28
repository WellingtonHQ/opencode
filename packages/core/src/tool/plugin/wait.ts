export * as WaitTool from "./wait.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Tool } from "@opencode/schema/tool"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"

export const name = "wait"

export const Input = Schema.Struct({})

const description = [
  "Pause until the background work you started finishes, then be woken automatically with its result.",
  "Call it only when you have nothing left to do that does not depend on that work; it ends your turn right away.",
  "It fails when no background work is running, so you keep going instead of waiting on nothing.",
].join(" ")

export const Plugin = {
  id: "opencode.tool.wait",
  effect: Effect.fn("WaitTool.Plugin")(function* (ctx: Context) {
    const jobs = yield* Job.Service
    const flags = yield* Flag.Service

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().agent_wait.enabled) return
        editor.add({
          name,
          description,
          input: Input,
          output: Schema.String,
          options: { codemode: false },
          execute: (_input, context) =>
            Effect.gen(function* () {
              const running = (yield* jobs.backgroundJobs).filter(
                (job) => job.sessionID === context.sessionID && job.status === "running",
              )
              if (running.length === 0)
                return yield* Effect.fail(
                  new Tool.Error({
                    message: "No background work is running. Continue with other work, or end your response.",
                  }),
                )
              const count = running.length
              return {
                output: `Paused: ${count} background job${count === 1 ? "" : "s"} still running. You will be woken automatically when they finish. End your response now.`,
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
