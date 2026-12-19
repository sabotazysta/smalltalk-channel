// Global after-all hook (bunfig.toml [test].preload): remove temp HOMEs made by startPlugin.
import { afterAll } from 'bun:test'
import { removeTempHomes } from './fake-ircd'

afterAll(() => removeTempHomes())
