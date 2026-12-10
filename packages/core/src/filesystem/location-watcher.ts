export * as LocationWatcher from "./location-watcher.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Cause, Context, Effect, Exit, Layer, Scope, Semaphore, Stream } from "effect"
import { FileSystem } from "@opencode/schema/filesystem"
import path from "path"
import os from "os"
import { Bus } from "../bus.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "../git.js"
import { Location } from "../location.js"
import { Plugin } from "../plugin.js"
import { LocationWatcherPolicy } from "./location-watcher-policy.js"
import { Watcher } from "./watcher.js"

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@opencode/LocationWatcher") {}

const defaults = [".git", ".hg", ".svn", "node_modules", "**/{.git,.hg,.svn,node_modules}/**"]

/** Coalesces bursts of native updates into one event per path. */
const COALESCE_MS = 100

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const watcher = yield* Watcher.Service
    const bus = yield* Bus.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const policy = yield* LocationWatcherPolicy.Service
    const emit = (change: { file: string; event: "add" | "change" | "unlink" }) =>
      bus.publish(FileSystem.Event.Changed, change)
    const target = yield* Effect.cached(
      Effect.gen(function* () {
        if (location.vcs?.type === "git") {
          const resolved = (yield* git.repo.discover(location.directory))?.gitDirectory
          const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)) : undefined
          if (vcs) return { path: path.join(vcs, "HEAD"), aliases: [".git", vcs, ...(resolved ? [resolved] : [])] }
        }
        if (location.vcs?.type === "hg") {
          const store = location.vcs.store
          const vcs = yield* fs.realPath(store).pipe(Effect.orElseSucceed(() => store))
          return { path: path.join(vcs, "branch"), aliases: [".hg", vcs] }
        }
      }).pipe(
        Effect.withSpan("LocationWatcher.target", { attributes: { directory: location.directory } }),
        Effect.catchCause((cause) =>
          Effect.logError("failed to resolve location watcher target", { cause }).pipe(Effect.as(undefined)),
        ),
      ),
    )
    const lock = Semaphore.makeUnsafe(1)
    let stopped = false
    const active = new Map<string, Scope.Closeable>()
    const reconcile = () =>
      lock.withPermit(
        Effect.gen(function* () {
          if (stopped) return
          const resolved = yield* target
          const ignore = policy.current()
          const inputs: Watcher.WatchInput[] = []
          const directory = path.resolve(location.directory)
          const home = path.resolve(os.homedir())
          const isHome =
            process.platform === "win32" ? directory.toLowerCase() === home.toLowerCase() : directory === home
          if (!isHome && directory !== path.parse(directory).root) {
            inputs.push({
              path: directory,
              type: "directory",
              ignore: [...new Set([...defaults, ...ignore])].toSorted(),
            })
          }
          if (resolved && !resolved.aliases.some((alias) => ignore.includes(alias))) {
            inputs.push({ path: resolved.path, type: "file" })
          }
          const next = new Map(inputs.map((input) => [JSON.stringify(input), input]))
          for (const [key, scope] of active) {
            if (next.has(key)) continue
            yield* Scope.close(scope, Exit.void)
            active.delete(key)
          }
          for (const [key, input] of next) {
            if (active.has(key)) continue
            const scope = yield* Scope.make()
            active.set(key, scope)
            yield* Effect.gen(function* () {
              const updates = yield* watcher.subscribe(input)
              const pending = new Map<string, { file: string; event: "add" | "change" | "unlink" }>()
              let flushing = false
              yield* Stream.runForEach(updates, (update) =>
                Effect.gen(function* () {
                  const change: { file: string; event: "add" | "change" | "unlink" } = {
                    file: update.path,
                    event: update.type === "create" ? "add" : update.type === "update" ? "change" : "unlink",
                  }
                  pending.set(change.file, change)
                  if (flushing) return
                  flushing = true
                  yield* Effect.sleep(`${COALESCE_MS} millis`).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        flushing = false
                        for (const entry of pending.values()) yield* emit(entry)
                        pending.clear()
                      }),
                    ),
                    Effect.forkIn(scope, { startImmediately: true }),
                  )
                }),
              )
            }).pipe(
              Effect.catchCauseIf(
                (cause) => !Cause.hasInterrupts(cause),
                (cause) =>
                  Effect.logError("location watcher subscription failed", { path: input.path, cause }).pipe(
                    Effect.andThen(Scope.close(scope, Exit.void)),
                    Effect.andThen(Effect.sync(() => active.delete(key))),
                  ),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            )
          }
        }).pipe(Effect.withSpan("LocationWatcher.reconcile", { attributes: { directory: location.directory } })),
      )
    yield* Effect.addFinalizer(() =>
      lock.withPermit(
        Effect.gen(function* () {
          stopped = true
          for (const scope of active.values()) yield* Scope.close(scope, Exit.void)
          active.clear()
        }),
      ),
    )
    yield* policy.observe(reconcile)
    yield* Effect.gen(function* () {
      yield* Plugin.awaitActivation
      yield* reconcile()
    }).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.logError("failed to start location watcher", { cause }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of({})
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Watcher.node, FSUtil.node, Location.node, Git.node, Bus.node, Plugin.node, LocationWatcherPolicy.node],
})
