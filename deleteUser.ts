import AWS = require('aws-sdk')
import {
  deleteAllUserData,
  getThingsOfUser,
  getUserRecord,
  isUserNotFoundError,
} from './db'
import { deleteThingCompletely, findThingsOfUserInIndex } from './cleanup'
import { publish } from './mqtt'
import { getBlockingSubscriptions } from './subscription'

AWS.config.update({ region: process.env.VSH_IOT_REGION })

export class UserNotFoundError extends Error {}

export class ActiveSubscriptionError extends Error {
  constructor(public subscriptions: string[]) {
    super(`user has active subscription(s): ${subscriptions.join(', ')}`)
  }
}

export interface DeleteUserResult {
  userId: string
  thingsDeleted: string[]
  recordsDeleted: number
}

/**
 * Deletes all data of a user: AWS IoT things (incl. certificates and shadows) and all
 * DynamoDB records. Refuses if the user still has a (potentially) billable subscription
 * with Stripe or Paddle. Safe to re-run after a partial failure.
 */
export async function deleteUser(userId: string): Promise<DeleteUserResult> {
  let userRecord
  try {
    //never refresh the Amazon token here: a failing refresh must not block deletion
    userRecord = await getUserRecord(userId, false)
  } catch (e) {
    if (isUserNotFoundError(e)) {
      throw new UserNotFoundError(e as string)
    }
    throw e
  }

  const blocking = await getBlockingSubscriptions(userRecord)
  if (blocking.length > 0) {
    throw new ActiveSubscriptionError(blocking)
  }

  const thingIds = [
    ...new Set([
      ...(await getThingsOfUser(userId)),
      ...(await findThingsOfUserInIndex(userId)),
    ]),
  ]
  console.log(`deleteUser ${userId}: things to delete:`, thingIds)

  //IoT cleanup has to happen BEFORE the DB records are gone: the Alexa undiscovery
  //inside deleteThingCompletely() needs the user's tokens.
  for (const thingId of thingIds) {
    if (!(await thingExists(thingId))) {
      //e.g. already removed by an earlier, partially failed run
      console.log(`thing ${thingId} does not exist anymore, skipping`)
      continue
    }
    await killThing(thingId)
    await deleteAllShadows(thingId)
    await deleteThingCompletely(userId, thingId)
  }

  const recordsDeleted = await deleteAllUserData(userId)

  const result = { userId, thingsDeleted: thingIds, recordsDeleted }
  console.log('deleteUser DONE:', result)
  return result
}

async function thingExists(thingName: string): Promise<boolean> {
  try {
    await new AWS.Iot().describeThing({ thingName }).promise()
    return true
  } catch (e) {
    if (isResourceNotFound(e)) return false
    throw e
  }
}

async function killThing(thingId: string) {
  const reason = 'Your account has been deleted.'
  await publish(`vsh/${thingId}/service`, { operation: 'kill', reason })
  //for clients < v2.x.x
  await publish(`vsh/${thingId}/kill`, { reason })
}

async function deleteAllShadows(thingName: string) {
  const iotdata = new AWS.IotData({ endpoint: process.env.VSH_IOT_ENDPOINT })

  const shadowNames: string[] = []
  let nextToken: string | undefined
  do {
    const data = await iotdata
      .listNamedShadowsForThing({ thingName, nextToken, pageSize: 100 })
      .promise()
    shadowNames.push(...(data.results ?? []))
    nextToken = data.nextToken
  } while (nextToken)

  //undefined = classic (unnamed) shadow
  for (const shadowName of [...shadowNames, undefined]) {
    try {
      await iotdata.deleteThingShadow({ thingName, shadowName }).promise()
    } catch (e) {
      if (!isResourceNotFound(e)) throw e
    }
  }
}

function isResourceNotFound(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    (e as { code?: unknown }).code === 'ResourceNotFoundException'
  )
}
