import schema from '@deepseek-ai/schemastery'

const integer = (min: number, max: number, initial: number) =>
  schema.number().step(1).min(min).max(max).default(initial).volatile()

// DSH projects volatile fields into configForms and updates these references on save.
export const Config = schema.object({
  autoDetect: schema.boolean().default(true).volatile(),
  maxPages: integer(1, 500, 50),
  maxDetailPages: integer(0, 500, 0),
  batchSize: integer(1, 50, 8),
  retries: integer(0, 5, 2),
  readLimit: integer(1, 100, 15),
  browserTimeoutSeconds: integer(1, 45, 30),
})

export type PluginConfig = ReturnType<typeof Config>
export function preferences(config: PluginConfig) {
  return {
    maxPages: config.maxPages.get(),
    maxDetailPages: config.maxDetailPages.get(),
    batchSize: config.batchSize.get(),
    retries: config.retries.get(),
    readLimit: config.readLimit.get(),
    browserTimeoutSeconds: config.browserTimeoutSeconds.get(),
  }
}
export const defaults = preferences(Config({}))
export type Preferences = typeof defaults
