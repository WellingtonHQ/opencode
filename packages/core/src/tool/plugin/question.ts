export * as QuestionTool from "./question.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { CodeModeTool } from "../../codemode/tool.js"
import { Form } from "../../form.js"
import { Permission } from "../../permission.js"
import { Question } from "@opencode/schema/question"

export const name = "question"

export const description = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Usage notes:
- A "Type your own answer" option is added automatically; don't include a separate option for free form answers
- Set \`multiple: true\` to allow selecting more than one option
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label
- Never use this tool to yield the turn, pause, or keep the session open while waiting on background work (subagents, shell commands, jobs). If you have nothing to ask the user, end your response; you are resumed automatically when the background work finishes.`

/**
 * Phrases that mark a question whose only purpose is to yield the turn, keep the
 * session open, or ask permission to end it or to continue, rather than to learn
 * something from the user. A match rejects the question with an instruction to
 * end the response. Kept high-precision on purpose: a legitimate question never
 * says "end the turn", "keep the turn open", "placeholder", "yield", "resume on
 * wake", "continue when ready", or "nothing needs your input".
 */
const YIELD_PATTERNS: ReadonlyArray<RegExp> = [
  /\bend (the|this|my) turn\b/i,
  /\bkeep (the )?turn open\b/i,
  /\byield(ing)?\b/i,
  /\bplaceholder\b/i,
  /\bresume on (the )?wake\b/i,
  /\bcontinue when (i'?m )?ready\b/i,
  /\bnothing (needs|is needed) (your|my) input\b/i,
  /\bno input (is )?(needed|required|necessary)\b/i,
]

/**
 * An option label that is purely "permission to continue" — the agent is asking
 * to keep going, not offering the user a choice between distinct options. When
 * every explicit option is this, the question is a yield even if no phrase
 * pattern matched. Legitimate yes/no questions have two distinct options, so
 * this "every option" check does not catch them.
 */
const CONTINUE_OPTION = /\b(continue|go ahead|proceed|carry on|keep going)( when (i'?m )?ready)?\b/i

export const YIELD_MESSAGE =
  "Do not use the question tool to yield the turn, keep the session open, or ask permission to end it or to continue. End your response now; the session is resumed automatically when the background work (or an install's wake prompt) finishes."

const isYieldQuestion = (questions: ReadonlyArray<Question.Prompt>) =>
  questions.some((question) => {
    const fields = [question.question, question.header, ...question.options.flatMap((option) => [option.label, option.description])]
    if (YIELD_PATTERNS.some((pattern) => fields.some((field) => pattern.test(field)))) return true
    return question.options.length > 0 && question.options.every((option) => CONTINUE_OPTION.test(option.label))
  })

export const Input = Schema.Struct({
  questions: Schema.Array(Question.Prompt).check(Schema.isNonEmpty()).annotate({ description: "Questions to ask" }),
})

export const Output = Schema.Struct({
  answers: Schema.Array(Question.Answer),
})
export type Output = typeof Output.Type

export class CancelledError extends Schema.TaggedError<CancelledError>()("QuestionTool.CancelledError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export const toModelContent = (questions: ReadonlyArray<Question.Prompt>, answers: ReadonlyArray<Question.Answer>) => {
  const formatted = questions
    .map(
      (question, index) =>
        `"${question.question}"="${answers[index]?.length ? answers[index].join(", ") : "Unanswered"}"`,
    )
    .join(", ")
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
}

export const Plugin = {
  id: "opencode.tool.question",
  effect: Effect.fn("QuestionTool.Plugin")(function* (ctx: Context) {
    const forms = yield* Form.Service
    const permission = yield* Permission.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) => {
            if (isYieldQuestion(input.questions))
              return Effect.fail(new ToolFailure({ message: YIELD_MESSAGE }))
            return permission
              .assert({
                action: "question",
                resources: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Permission denied: question", error })),
                Effect.andThen(CodeModeTool.Parent),
                Effect.andThen((parent) =>
                  forms
                    .ask({
                      sessionID: context.sessionID,
                      title: "Questions",
                      metadata: {
                        kind: "question",
                        tool: { messageID: context.messageID, id: parent ?? context.id },
                      },
                      fields: [
                        toField(input.questions[0], 0),
                        ...input.questions.slice(1).map((question, index) => toField(question, index + 1)),
                      ],
                    })
                    .pipe(Effect.orDie),
                ),
                Effect.flatMap((state) => {
                  // Deliberate defect tunnel (see Permission.assert): a dismissal must dodge
                  // leaf `mapError` blankets so it never becomes model-facing tool output; it
                  // resurfaces as a typed failure at SessionModelRequest.executeTool.
                  // A dismissal with a message (e.g. from a non-interactive client) is ordinary
                  // model-facing feedback: the model continues instead of the step ending.
                  if (state.status === "cancelled" && state.message !== undefined)
                    return Effect.fail(new ToolFailure({ message: state.message }))
                  if (state.status === "cancelled") return Effect.die(new CancelledError())
                  const output = {
                    answers: input.questions.map((_, index): Question.Answer => {
                      const value = state.answer[`q${index}`]
                      if (value === undefined) return []
                      if (Array.isArray(value)) return Array.from(value)
                      return [String(value)]
                    }),
                  }
                  return Effect.succeed({
                    output,
                    content: toModelContent(input.questions, output.answers),
                    metadata: { answers: output.answers },
                  })
                }),
              )
          },
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function toField(question: Question.Prompt, index: number): Form.Field {
  return {
    key: `q${index}`,
    title: question.header,
    description: question.question,
    type: question.multiple === true ? "multiselect" : "string",
    options: question.options.map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  }
}
