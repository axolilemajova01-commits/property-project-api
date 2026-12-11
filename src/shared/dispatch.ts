import { distanceKm } from './places'
import { addDays, type Stay } from './stay'

export type Status = 'Awaiting provider' | 'Accepted' | 'Confirmed' | 'No match' | 'Cancelled'
export type StayDetails = {
  /** The place the guest searched for, and its centre. */
  destination: string
  latitude: number
  longitude: number
  start: string
  end: string
  guests: number
  rooms: number
  category: string
  options: string[]
  distance: number
}
export type Inventory = { verified: string[]; blockedDates: Record<string, string[]> }
export type DispatchEvent = { at: number; message: string }
export type StayRequest = StayDetails & {
  ref: string
  /** The account that made the request. */
  guestId: string
  status: Status
  provider?: Stay
  candidates: Stay[]
  tried: string[]
  deadline?: number
  fallback?: Stay
  swapped: boolean
  guestName?: string
  history: DispatchEvent[]
}
export type DispatchAction =
  | { type: 'submit'; ref: string; guestId: string; details: StayDetails; stays: Stay[] }
  | { type: 'accept' | 'decline' | 'swap' | 'cancel'; ref: string; provider: string }
  | { type: 'confirm'; ref: string; name: string }

const responseWindow = 5 * 60 * 1000
export const nightsFor = (details: StayDetails) =>
  Math.round((Date.parse(details.end) - Date.parse(details.start)) / 86400000)
export const priceFor = (request: StayRequest) =>
  nightsFor(request) * request.rooms * (request.provider?.rate ?? 0)

/** Stays that suit the request, nearest first, each with its distance from the searched place. */
export function matchingStays(details: StayDetails, stays: Stay[]) {
  return suitableStays(details, stays).filter(stay => stay.distance <= details.distance)
}
/** Like matchingStays, but ignoring the distance limit. Used to suggest the nearest option. */
export function suitableStays(details: StayDetails, stays: Stay[]) {
  return stays
    .filter(
      stay =>
        stay.capacity * details.rooms >= details.guests &&
        stay.rooms >= details.rooms &&
        stay.categories.includes(details.category) &&
        details.options.every(option => stay.features.includes(option)),
    )
    .map(stay => ({ ...stay, distance: Math.round(distanceKm(details, stay) * 10) / 10 }))
    .sort((a, b) => a.distance - b.distance)
}

function addEvent(request: StayRequest, at: number, message: string): StayRequest {
  return { ...request, history: [...request.history, { at, message }] }
}

function hasSpace(stay: Stay, request: StayRequest, requests: StayRequest[], inventory: Inventory) {
  const changes = new Map([[request.start, 0]])
  for (const other of requests) {
    if (other.ref === request.ref || other.end <= request.start || other.start >= request.end) continue
    const held =
      other.fallback?.name === stay.name ||
      (other.provider?.name === stay.name && (other.status === 'Accepted' || other.status === 'Confirmed'))
    if (!held) continue
    const start = other.start < request.start ? request.start : other.start
    changes.set(start, (changes.get(start) ?? 0) + other.rooms)
    changes.set(other.end, (changes.get(other.end) ?? 0) - other.rooms)
  }
  for (const date of inventory.blockedDates[stay.name] ?? []) {
    if (date < request.start || date >= request.end) continue
    const next = addDays(date, 1)
    changes.set(date, (changes.get(date) ?? 0) + 1)
    changes.set(next, (changes.get(next) ?? 0) - 1)
  }
  let reserved = 0
  for (const day of [...changes.keys()].sort()) {
    if (day >= request.end) break
    reserved += changes.get(day) ?? 0
    if (reserved + request.rooms > stay.rooms) return false
  }
  return true
}

function sendOffer(
  request: StayRequest,
  requests: StayRequest[],
  at: number,
  inventory: Inventory,
): StayRequest {
  const next = request.candidates.find(
    stay =>
      !request.tried.includes(stay.name) &&
      inventory.verified.includes(stay.name) &&
      hasSpace(stay, request, requests, inventory),
  )
  if (next)
    return addEvent(
      {
        ...request,
        status: 'Awaiting provider',
        provider: next,
        tried: [...request.tried, next.name],
        deadline: at + responseWindow,
      },
      at,
      'Request sent to ' + next.name + '.',
    )
  if (request.fallback) {
    return addEvent(
      {
        ...request,
        status: 'Accepted',
        provider: request.fallback,
        fallback: undefined,
        deadline: undefined,
      },
      at,
      'No alternate accepted. The original match was kept.',
    )
  }
  return addEvent(
    { ...request, status: 'No match', provider: undefined, deadline: undefined },
    at,
    'No eligible providers remain for this request.',
  )
}

export function expireOffers(requests: StayRequest[], at: number, inventory: Inventory) {
  return requests.map(request => {
    if (request.status !== 'Awaiting provider' || request.deadline === undefined || request.deadline > at)
      return request
    return sendOffer(
      addEvent(request, at, request.provider?.name + ' did not respond in time.'),
      requests,
      at,
      inventory,
    )
  })
}

export function applyDispatch(
  requests: StayRequest[],
  action: DispatchAction,
  at: number,
  inventory: Inventory,
) {
  if (action.type === 'submit') {
    if (requests.some(item => item.ref === action.ref)) return requests
    const request: StayRequest = {
      ...action.details,
      ref: action.ref,
      guestId: action.guestId,
      status: 'Awaiting provider',
      candidates: matchingStays(action.details, action.stays),
      tried: [],
      swapped: false,
      history: [],
    }
    return [
      sendOffer(addEvent(request, at, 'Guest submitted a stay request.'), requests, at, inventory),
      ...requests,
    ]
  }
  return requests.map(request => {
    if (request.ref !== action.ref) return request
    const provider = request.provider
    if (action.type === 'confirm' && request.status === 'Accepted' && action.name.trim()) {
      return addEvent(
        { ...request, status: 'Confirmed', guestName: action.name.trim() },
        at,
        'Guest confirmed the booking.',
      )
    }
    if (!provider || !('provider' in action) || action.provider !== provider.name) return request
    if (
      action.type === 'cancel' &&
      (request.status === 'Awaiting provider' || request.status === 'Accepted')
    ) {
      return addEvent(
        { ...request, status: 'Cancelled', deadline: undefined, fallback: undefined },
        at,
        'Guest cancelled the request.',
      )
    }
    if (action.type === 'swap' && request.status === 'Accepted' && !request.swapped) {
      const alternate = request.candidates.filter(
        stay =>
          stay.rate === provider.rate &&
          !request.tried.includes(stay.name) &&
          inventory.verified.includes(stay.name) &&
          hasSpace(stay, request, requests, inventory),
      )
      if (!alternate.length)
        return addEvent(
          { ...request, swapped: true },
          at,
          'No eligible alternate is available at the same price. The original match was kept.',
        )
      return sendOffer(
        addEvent(
          { ...request, candidates: alternate, fallback: provider, swapped: true },
          at,
          'Guest requested a same-price swap.',
        ),
        requests,
        at,
        inventory,
      )
    }
    if (request.status !== 'Awaiting provider') return request
    if ((request.deadline ?? 0) <= at)
      return sendOffer(
        addEvent(request, at, provider.name + ' did not respond in time.'),
        requests,
        at,
        inventory,
      )
    if (action.type === 'decline')
      return sendOffer(
        addEvent(request, at, provider.name + ' declined the request.'),
        requests,
        at,
        inventory,
      )
    if (action.type === 'accept') {
      if (!inventory.verified.includes(provider.name) || !hasSpace(provider, request, requests, inventory)) {
        return sendOffer(
          addEvent(request, at, provider.name + ' is no longer eligible for this request.'),
          requests,
          at,
          inventory,
        )
      }
      return addEvent(
        { ...request, status: 'Accepted', deadline: undefined, fallback: undefined },
        at,
        provider.name + ' accepted the request.',
      )
    }
    return request
  })
}
