import { startRoutinesSync } from './store'

export { RoutinesView } from './RoutinesView'

// Runs on import (App imports this module at startup): keeps routine state in sync and files
// finished runs as Review tasks even while the Routines view isn't open.
startRoutinesSync()
