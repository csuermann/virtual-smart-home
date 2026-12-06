import AWS = require('aws-sdk')
import { getDevicesOfThing, getUserRecord, postponeTokenDeletion } from './db'
import { handleBackchannelBulkUndiscover } from './handler'

AWS.config.update({ region: process.env.VSH_IOT_REGION })

const iot = new AWS.Iot()

async function getStaleThings(): Promise<string[]> {
  const timestampInPast =
    Math.floor(new Date().getTime() / 1000) - 60 * 60 * 24 * 30 //30 days ago
  console.log('cutoff:', new Date(timestampInPast * 1000).toISOString())
  const params = {
    maxResults: 50,
    queryString: `thingName:vsht* AND connectivity.connected:false AND ((NOT shadow.reported.connected:*) OR shadow.metadata.reported.connected.timestamp < ${timestampInPast})`,
  }

  return new Promise((resolve, reject) => {
    iot.searchIndex(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(data.things.map((e) => e.thingName))
      }
    })
  })
}

async function getThingPrincipal(thingName) {
  const params = {
    thingName,
  }

  return new Promise((resolve, reject) => {
    iot.listThingPrincipals(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(data.principals[0])
      }
    })
  })
}

async function detachPolicy(principalArn) {
  const params = {
    policyName: process.env.VSH_IOT_POLICY,
    target: principalArn,
  }

  return new Promise((resolve, reject) => {
    iot.detachPolicy(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(true)
      }
    })
  })
}

async function updateCertificateToInactive(principalArn) {
  const params = {
    certificateId: principalArn.match(/cert\/(.+)/)[1],
    newStatus: 'INACTIVE',
  }

  return new Promise((resolve, reject) => {
    iot.updateCertificate(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(true)
      }
    })
  })
}

async function detachThingPrincipal(thingName, principalArn) {
  const params = {
    thingName,
    principal: principalArn,
  }

  return new Promise((resolve, reject) => {
    iot.detachThingPrincipal(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(true)
      }
    })
  })
}

async function deleteCertificate(principalArn) {
  const params = {
    certificateId: principalArn.match(/cert\/(.+)/)[1],
    forceDelete: true,
  }

  return new Promise((resolve, reject) => {
    iot.deleteCertificate(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(true)
      }
    })
  })
}

async function deleteThing(thingName) {
  const params = {
    thingName,
  }

  return new Promise((resolve, reject) => {
    iot.deleteThing(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(true)
      }
    })
  })
}

async function describeThing(thingName) {
  const params = {
    thingName,
  }

  return new Promise((resolve, reject) => {
    iot.describeThing(params, function (err, data) {
      if (err) {
        reject(err)
      } else {
        resolve(data)
      }
    })
  })
}

async function totallyCleanUpThing(thingName) {
  console.log('totallyCleanUpThing::', thingName)

  const data: any = await describeThing(thingName)
  const { userId } = data.attributes

  //skip cleaning up things belonging to pro plan customers.
  //do NOT refresh the access token here: we only need the plan, and a failing token
  //refresh used to throw before the PRO check ran, so the safeguard dropped out
  //exactly for the accounts that needed it most.
  const account = await getUserRecord(userId, false)
  if (account.plan === 'pro') {
    await postponeTokenDeletion(userId, 60)

    throw new Error(
      `skipping PRO plan customer ${userId}, thingId ${thingName}`
    )
  }

  await deleteThingCompletely(userId, thingName)
}

/**
 * Undiscovers the thing's devices from Alexa (best effort), then removes the thing's
 * certificate and the thing itself from AWS IoT. Does NOT touch any DynamoDB records.
 * Must run while the user's TOKEN record still exists (needed for the Alexa undiscovery).
 */
export async function deleteThingCompletely(userId: string, thingName: string) {
  const devices = await getDevicesOfThing(userId, thingName)
  console.log('devices::', devices.length)

  if (devices.length > 0) {
    console.log(`bulk undiscovering ${devices.length} devices...`)
    try {
      await handleBackchannelBulkUndiscover({ thingId: thingName, devices })
    } catch (e) {
      console.log(`bulk undiscovering failed with error: ${e.message}`)
    }
  }

  const principalArn = await getThingPrincipal(thingName)
  console.log('principalArn::', principalArn)

  if (principalArn) {
    console.log(`detaching ${process.env.VSH_IOT_POLICY} from certificate...`)
    await detachPolicy(principalArn)

    console.log('updating certificate to INACTIVE...')
    await updateCertificateToInactive(principalArn)

    console.log('detaching thing from certificate...')
    await detachThingPrincipal(thingName, principalArn)

    console.log('deleting certificate...')
    await deleteCertificate(principalArn)
  } else {
    console.log('no principal attached, skipping certificate cleanup')
  }

  console.log('deleting thing...')
  await deleteThing(thingName)

  console.log('>>> DONE for thingId ' + thingName)
}

export const cleanup = async function (event, context) {
  const staleThings = await getStaleThings()
  const thingsDeleted = []
  const thingsNotDeleted = []

  console.log('STALE THINGS::', staleThings)

  for (const thingName of staleThings) {
    try {
      await totallyCleanUpThing(thingName)
      thingsDeleted.push(thingName)
    } catch (e) {
      console.log('EXCEPTION', e.message)
      thingsNotDeleted.push(thingName)
    }
  }

  console.log('THINGS DELETED::', thingsDeleted)
  console.log('THINGS _NOT_ DELETED::', thingsNotDeleted)

  return {
    thingsDeleted,
    thingsNotDeleted,
  }
}

/**
 * Finds all things carrying the given userId attribute via fleet indexing. This also
 * catches things without any device records (which getThingsOfUser() cannot see).
 */
export async function findThingsOfUserInIndex(
  userId: string
): Promise<string[]> {
  const thingNames: string[] = []
  let nextToken: string | undefined

  do {
    const data = await iot
      .searchIndex({
        queryString: `attributes.userId:"${userId.replace(/"/g, '\\"')}"`,
        maxResults: 100,
        nextToken,
      })
      .promise()
    for (const thing of data.things ?? []) {
      if (thing.thingName) thingNames.push(thing.thingName)
    }
    nextToken = data.nextToken
  } while (nextToken)

  return thingNames
}
