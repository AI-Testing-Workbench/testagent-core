import { Config } from "@/config/config"
import { emptyConsoleState } from "@/config/console-state"
import { Effect, Layer } from "effect"

export function make(overrides: Partial<Config.Interface> = {}) {
  return Config.Service.of({
    get: () => Effect.succeed({}),
    getGlobal: () => Effect.succeed({}),
    getConsoleState: () => Effect.succeed(emptyConsoleState),
    update: () => Effect.void,
    updateGlobal: (config) => Effect.succeed({ info: config, changed: false }),
    invalidate: () => Effect.void,
    invalidateInstance: () => Effect.void, // testagent_change
    onWrite: () => Effect.void, // testagent_change
    compare: () => Effect.succeed(undefined), // testagent_change
    directories: () => Effect.succeed([]),
    testagentDirectories: () => Effect.succeed([]), // testagent_change
    waitForDependencies: () => Effect.void,
    warnings: () => Effect.succeed([]), // testagent_change
    reportWarning: () => Effect.void, // testagent_change
    setPluginStatus: () => Effect.void, // testagent_change
    ...overrides,
  })
}

export function layer(overrides?: Partial<Config.Interface>) {
  return Layer.succeed(Config.Service, make(overrides))
}

export * as TestConfig from "./config"
