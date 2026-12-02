import { generateOfficeOutput, officeModel } from '../provider.mjs'
import { pricedModel, priceUsage } from '../usage.mjs'

const prefix = 'projento:office:v1:'
const hold = 211000000
const reservationKey = (token) => prefix + 'company-reservation:' + token

const reserve = `
if redis.call('exists', KEYS[5]) == 1 then return 4 end
local c = cjson.decode(redis.call('get',KEYS[1])).company
local agent = c.agents[ARGV[1]]
local limits = {c.monthlyCents, agent.dailyCents, agent.monthlyCents}
for i = 1, 3 do
  local totals = redis.call('hmget',KEYS[i+1],'spent','held')
  if tonumber(totals[1] or 0)+tonumber(totals[2] or 0)+tonumber(ARGV[2]) > limits[i]*10000000 then return i end
end
for i=2,4 do redis.call('hincrby',KEYS[i],'held',ARGV[2]) end
redis.call('hset',KEYS[5],'month',KEYS[2],'day',KEYS[3],'agentMonth',KEYS[4],'scope',KEYS[6],'amount',ARGV[2],'state','held')
return 0`
const settle = `
local record = redis.call('hmget',KEYS[1],'state','amount','month','day','agentMonth','scope')
if record[1] ~= 'held' then return 0 end
for i=3,5 do
  redis.call('hincrby',record[i],'held',-tonumber(record[2]))
  redis.call('hincrby',record[i],'spent',ARGV[1])
  redis.call('hincrby',record[i],'calls',1)
  redis.call('hincrby',record[i],'tokens',ARGV[2])
end
redis.call('hincrby',record[6],'spent',ARGV[1])
redis.call('hset',KEYS[1],'state','settled','actual',ARGV[1])
redis.call('expire',KEYS[1],2678400)
return 1`

export async function reconcileCall(store, token, dollars) {
  if (typeof dollars !== 'string' || !/^\d{1,4}(\.\d{1,9})?$/.test(dollars))
    throw new Error('Enter the verified provider charge in US dollars.')
  await store.eval(settle, [reservationKey(token)], [Math.round(Number(dollars) * 1e9), 0])
}

export async function paidReply(store, role, request, task) {
  const model = officeModel()
  if (!pricedModel(model))
    throw Object.assign(new Error('The configured model needs a verified price.'), { manual: true })
  const date = new Date()
  const day = date.toISOString().slice(0, 10),
    month = day.slice(0, 7)
  const keys = [
    prefix + 'usage:' + month,
    prefix + 'agent:' + role + ':' + day,
    prefix + 'agent:' + role + ':' + month
  ]
  // Conservative reservation for the entire supported input window and response.
  const ticket = reservationKey(task.lease.token)
  const scope = prefix + 'objective-usage:' + (task.objective || task.id)
  const limit = await store.eval(reserve, [prefix + 'state', ...keys, ticket, scope], [role, hold])
  if (limit === 4)
    throw Object.assign(new Error('This call was already reserved.'), { manual: true, uncertain: true })
  if (limit) {
    const boundary = new Date(date)
    boundary.setUTCHours(0, 0, 0, 0)
    if (limit === 2) boundary.setUTCDate(boundary.getUTCDate() + 1)
    else {
      boundary.setUTCDate(1)
      boundary.setUTCMonth(boundary.getUTCMonth() + 1)
    }
    const reason = [
      '',
      'the office monthly allowance',
      'the agent’s daily allowance',
      'the agent’s monthly allowance'
    ][limit]
    throw Object.assign(new Error('There is insufficient room in ' + reason + ' for another reply.'), {
      resume: boundary.toISOString(),
      budget: true
    })
  }
  let measured,
    rejected = false
  try {
    const result = await generateOfficeOutput(request, (usage, actual) => {
      measured = priceUsage(usage, actual || model)
    })
    if (measured?.cost == null) throw new Error('Provider usage missing.')
    return result
  } catch (e) {
    rejected = Boolean(e.providerRejected)
    if (!rejected && measured?.cost == null) {
      throw Object.assign(
        new Error('Provider usage is uncertain. The allowance is reserved. Check charges before retrying.'),
        { manual: true, uncertain: true }
      )
    }
    throw e
  } finally {
    const known = rejected || measured?.cost != null
    if (known) {
      const args = [measured?.cost || 0, measured?.tokens || 0]
      try {
        await store.eval(settle, [ticket], args)
      } catch {
        try {
          await store.eval(settle, [ticket], args)
        } catch {
          throw Object.assign(new Error('Usage settlement needs checking.'), { manual: true, uncertain: true })
        }
      }
    }
  }
}

export async function objectiveCharges(store, goals) {
  const items = goals.slice(-20)
  if (!items.length) return []
  const pipeline = store.pipeline()
  for (const goal of items) {
    pipeline.hget(prefix + 'objective-usage:' + goal.id, 'spent')
    pipeline.hget(prefix + 'objective-usage:' + (goal.intakeId || goal.id), 'spent')
  }
  const costs = await pipeline.exec()
  return items.map((goal, index) => ({
    title: goal.label || goal.title,
    dollars: (Number(costs[index * 2] || 0) + (goal.intakeId ? Number(costs[index * 2 + 1] || 0) : 0)) / 1e9
  }))
}
