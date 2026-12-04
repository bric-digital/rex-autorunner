// Prints the condition each identifier is assigned in a study.
import { parseArgs } from 'node:util'
import { conditionForParticipant } from '../src/service-worker.mts'

const USAGE = 'Usage: npm run condition-for-id -- --study <study id> --conditions <id,id> [--json] <identifier>...'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    study: { type: 'string' },
    conditions: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
})

const conditionIds = (values.conditions ?? '').split(',').filter((id) => id.length > 0)
if (!values.study || conditionIds.length === 0 || positionals.length === 0) {
  console.error(USAGE)
  process.exit(2)
}

const assignments = []
for (const identifier of positionals) {
  assignments.push({ identifier, condition: await conditionForParticipant(identifier, values.study, conditionIds) })
}

if (values.json) {
  console.log(JSON.stringify(assignments))
} else {
  for (const { identifier, condition } of assignments) {
    console.log(`${identifier}\t${condition}`)
  }
}
