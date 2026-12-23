/**
 * Rebuilds src/shared/place-list.ts from the GeoNames list of South African places.
 * Download and unzip https://download.geonames.org/export/dump/ZA.zip, then run:
 *   npm run places:build -- path/to/ZA.txt
 * and copy src/shared/place-list.ts to the web app.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { distanceKm, otherNames, placeKey, places, type Place } from '../src/shared/places'

const file = process.argv[2]
if (!file) throw new Error('Give the path to ZA.txt')

const provinces: Record<string, string> = {
  '02': 'KwaZulu-Natal',
  '03': 'Free State',
  '05': 'Eastern Cape',
  '06': 'Gauteng',
  '07': 'Mpumalanga',
  '08': 'Northern Cape',
  '09': 'Limpopo',
  '10': 'North West',
  '11': 'Western Cape',
}
/** Moved from North West to Gauteng when the provincial border changed; GeoNames still has the old one. */
const nowGauteng = new Set(['Ga-Rankuwa', 'Hammanskraal', 'Winterveld'])
/** Cities, towns, townships and suburbs. Leaves out farms, ruins and unnamed localities. */
const kinds = new Set(['PPL', 'PPLX', 'PPLC', 'PPLA', 'PPLA2', 'PPLA3', 'PPLA4'])

/** Hand-written places that are part of a bigger town, so they aren't used to describe where another is. */
const partOfTown = new Set(
  (
    'Rosebank,Fourways,Hatfield,Mamelodi,Eersterust,Olievenhoutbosch,Temba,Soshanguve,Cosmo City,Tembisa,' +
    'Thokoza,Camps Bay,Khayelitsha,Gugulethu,Delft,Umlazi,KaNyamazane,Kabokweni'
  ).split(','),
)

type Found = Place & { population: number; suburb: boolean; seat: boolean }
const found: Found[] = readFileSync(file, 'utf8')
  .split('\n')
  .map(line => line.split('\t'))
  // South of -35 are the Prince Edward Islands, near Antarctica.
  .filter(row => kinds.has(row[7]) && provinces[row[10]] && Number(row[4]) > -35)
  .map(row => {
    const name = row[1].replace(/ \(\d+\)$/, '').trim()
    return {
      name,
      province: nowGauteng.has(name) ? 'Gauteng' : provinces[row[10]],
      latitude: Number(row[4]),
      longitude: Number(row[5]),
      population: Number(row[14]) || 0,
      suburb: row[7] === 'PPLX',
      seat: row[7].startsWith('PPLA') || row[7] === 'PPLC',
    }
  })
  // Best known first: this is also the order suggestions appear in.
  .sort(
    (a, b) =>
      b.population - a.population ||
      Number(b.suburb) - Number(a.suburb) ||
      a.name.localeCompare(b.name, 'en'),
  )

// The hand-written places come first and keep their plain names.
const known = new Map(places.map(place => [placeKey(place.name), place]))
for (const [other, name] of Object.entries(otherNames)) {
  const place = known.get(placeKey(name))
  if (place) known.set(placeKey(other), place)
}

const byName = new Map<string, Found[]>()
for (const place of found) {
  const key = placeKey(place.name)
  const same = known.get(key)
  if (!key || (same && distanceKm(same, place) < 15)) continue
  const group = byName.get(key) ?? []
  // The same place is sometimes listed twice, a short distance apart.
  if (!group.some(other => distanceKm(other, place) < 5)) group.push(place)
  byName.set(key, group)
}

// Sections of a place, such as "Soshanguve L", are suggested after everything else.
const all = [...places, ...found]
const byFullName = new Map<string, Place[]>()
for (const place of all) byFullName.set(place.name, [...(byFullName.get(place.name) ?? []), place])
function isSection(place: Found) {
  const words = place.name.split(/[ -]/)
  return words.some((_, i) => {
    const start = place.name.slice(0, words.slice(0, i).join(' ').length)
    return i > 0 && byFullName.get(start)?.some(whole => distanceKm(whole, place) < 15)
  })
}
const ordered = [...found.filter(place => !isSection(place)), ...found.filter(isSection)]

// Places that share a name are told apart by the nearest larger town: "Arcadia, Pretoria".
const towns: Place[] = [
  ...places.filter(place => !partOfTown.has(place.name)),
  ...found.filter(place => place.seat),
]
function withTown(place: Place) {
  const others = towns.filter(town => placeKey(town.name) !== placeKey(place.name))
  const nearest = others.reduce((a, b) => (distanceKm(b, place) < distanceKm(a, place) ? b : a))
  return place.name + ', ' + nearest.name
}
const names = new Set(known.keys())
let skipped = 0
const lines: string[] = []
const code = Object.fromEntries(Object.values(provinces).map((name, i) => [name, i]))
for (const place of ordered) {
  const key = placeKey(place.name)
  const group = byName.get(key)
  if (!group?.includes(place)) continue
  const next = group.find(other => other !== place)
  const main = !next || (place === group[0] && place.population >= Math.max(20_000, next.population * 5))
  const name = main && !known.has(key) ? place.name : withTown(place)
  if (names.has(placeKey(name)) || /[|`\\$]/.test(name)) {
    skipped++
    continue
  }
  names.add(placeKey(name))
  lines.push([name, code[place.province], place.latitude.toFixed(3), place.longitude.toFixed(3)].join('|'))
}

writeFileSync(
  new URL('../src/shared/place-list.ts', import.meta.url),
  `// Made by scripts/build-places.ts in the API. Don't edit it by hand.
// Place names from GeoNames (https://www.geonames.org), CC BY 4.0. Changed for Ntlo.

export const listProvinces = [
${Object.values(provinces)
  .map(name => `  '${name}',\n`)
  .join('')}]

/** One place per line, best known first: name|province|latitude|longitude */
export const placeList = \`${lines.join('\n')}\`
`,
)
console.log(lines.length + ' places written, ' + skipped + ' left out because their label was already taken')
