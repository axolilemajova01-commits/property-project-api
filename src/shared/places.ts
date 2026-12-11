/** A town, city or suburb a guest can search around. Coordinates are its approximate centre. */
export type Place = { name: string; province: string; latitude: number; longitude: number }

export const places: Place[] = [
  // Gauteng
  ['Johannesburg', 'Gauteng', -26.2041, 28.0473],
  ['Pretoria', 'Gauteng', -25.7479, 28.2293],
  ['Sandton', 'Gauteng', -26.1076, 28.0567],
  ['Rosebank', 'Gauteng', -26.1452, 28.0436],
  ['Randburg', 'Gauteng', -26.0936, 28.0064],
  ['Fourways', 'Gauteng', -26.0167, 28.0106],
  ['Midrand', 'Gauteng', -25.9992, 28.1263],
  ['Centurion', 'Gauteng', -25.8603, 28.1894],
  ['Hatfield', 'Gauteng', -25.7487, 28.238],
  ['Mamelodi', 'Gauteng', -25.72, 28.3958],
  ['Soweto', 'Gauteng', -26.2485, 27.854],
  ['Roodepoort', 'Gauteng', -26.1625, 27.8725],
  ['Krugersdorp', 'Gauteng', -26.0858, 27.7764],
  ['Kempton Park', 'Gauteng', -26.1, 28.2333],
  ['Benoni', 'Gauteng', -26.1885, 28.3208],
  ['Boksburg', 'Gauteng', -26.2125, 28.2625],
  ['Germiston', 'Gauteng', -26.2309, 28.1772],
  ['Vereeniging', 'Gauteng', -26.6731, 27.9261],
  ['Vanderbijlpark', 'Gauteng', -26.7114, 27.8378],
  // Western Cape
  ['Cape Town', 'Western Cape', -33.9249, 18.4241],
  ['Camps Bay', 'Western Cape', -33.95, 18.377],
  ['Stellenbosch', 'Western Cape', -33.9321, 18.8602],
  ['Paarl', 'Western Cape', -33.7342, 18.9621],
  ['Franschhoek', 'Western Cape', -33.9133, 19.1169],
  ['Somerset West', 'Western Cape', -34.0787, 18.8433],
  ['Hermanus', 'Western Cape', -34.4187, 19.2345],
  ['Langebaan', 'Western Cape', -33.092, 18.033],
  ['Worcester', 'Western Cape', -33.6465, 19.4485],
  ['Mossel Bay', 'Western Cape', -34.1831, 22.146],
  ['George', 'Western Cape', -33.963, 22.4617],
  ['Oudtshoorn', 'Western Cape', -33.59, 22.2014],
  ['Knysna', 'Western Cape', -34.0363, 23.0471],
  ['Plettenberg Bay', 'Western Cape', -34.0527, 23.3716],
  // KwaZulu-Natal
  ['Durban', 'KwaZulu-Natal', -29.8587, 31.0218],
  ['Umhlanga', 'KwaZulu-Natal', -29.727, 31.0844],
  ['Ballito', 'KwaZulu-Natal', -29.539, 31.2144],
  ['Pietermaritzburg', 'KwaZulu-Natal', -29.6006, 30.3794],
  ['Richards Bay', 'KwaZulu-Natal', -28.7807, 32.0383],
  ['Margate', 'KwaZulu-Natal', -30.8636, 30.3705],
  ['Ladysmith', 'KwaZulu-Natal', -28.5539, 29.7784],
  ['Newcastle', 'KwaZulu-Natal', -27.7577, 29.9318],
  // Eastern Cape
  ['Gqeberha', 'Eastern Cape', -33.9608, 25.6022],
  ['Jeffreys Bay', 'Eastern Cape', -34.0507, 24.9192],
  ['Makhanda', 'Eastern Cape', -33.3042, 26.5328],
  ['Port Alfred', 'Eastern Cape', -33.5906, 26.891],
  ['East London', 'Eastern Cape', -33.0153, 27.9116],
  ['Mthatha', 'Eastern Cape', -31.5889, 28.7844],
  // Free State
  ['Bloemfontein', 'Free State', -29.0852, 26.1596],
  ['Welkom', 'Free State', -27.9774, 26.7351],
  ['Parys', 'Free State', -26.9, 27.45],
  ['Bethlehem', 'Free State', -28.2308, 28.3071],
  ['Clarens', 'Free State', -28.5167, 28.4167],
  // Limpopo
  ['Polokwane', 'Limpopo', -23.9045, 29.4689],
  ['Mokopane', 'Limpopo', -24.1944, 29.0097],
  ['Bela-Bela', 'Limpopo', -24.8848, 28.2934],
  ['Tzaneen', 'Limpopo', -23.8332, 30.1635],
  ['Hoedspruit', 'Limpopo', -24.3533, 30.9653],
  ['Thohoyandou', 'Limpopo', -22.9456, 30.485],
  ['Musina', 'Limpopo', -22.3381, 30.0417],
  // Mpumalanga
  ['Mbombela', 'Mpumalanga', -25.4753, 30.9694],
  ['White River', 'Mpumalanga', -25.3319, 31.0089],
  ['Hazyview', 'Mpumalanga', -25.0433, 31.1263],
  ['Sabie', 'Mpumalanga', -25.0978, 30.7795],
  ['Graskop', 'Mpumalanga', -24.9333, 30.8333],
  ['Dullstroom', 'Mpumalanga', -25.4167, 30.1],
  ['Emalahleni', 'Mpumalanga', -25.8713, 29.2332],
  ['Middelburg', 'Mpumalanga', -25.7751, 29.4648],
  ['Secunda', 'Mpumalanga', -26.55, 29.1667],
  // North West
  ['Rustenburg', 'North West', -25.6676, 27.2421],
  ['Hartbeespoort', 'North West', -25.7477, 27.896],
  ['Sun City', 'North West', -25.334, 27.0927],
  ['Potchefstroom', 'North West', -26.7145, 27.097],
  ['Klerksdorp', 'North West', -26.8521, 26.6667],
  ['Mahikeng', 'North West', -25.856, 25.6403],
  // Northern Cape
  ['Kimberley', 'Northern Cape', -28.7282, 24.7499],
  ['Upington', 'Northern Cape', -28.4478, 21.2561],
  ['Springbok', 'Northern Cape', -29.6643, 17.8865],
].map(([name, province, latitude, longitude]) => ({
  name: name as string,
  province: province as string,
  latitude: latitude as number,
  longitude: longitude as number,
}))

/** The place with exactly this name, ignoring case and extra spaces. */
export function findPlace(name: string) {
  const wanted = name.trim().toLowerCase()
  return wanted ? places.find(place => place.name.toLowerCase() === wanted) : undefined
}

/** Up to `limit` places for a search box: names starting with the text first, then names containing it. */
export function suggestPlaces(text: string, limit = 6) {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return []
  const starts = places.filter(place => place.name.toLowerCase().startsWith(wanted))
  const contains = places.filter(
    place => !starts.includes(place) && place.name.toLowerCase().includes(wanted),
  )
  return [...starts, ...contains].slice(0, limit)
}

type Point = { latitude: number; longitude: number }
/** Straight-line distance in kilometres between two points (haversine). */
export function distanceKm(a: Point, b: Point) {
  const radians = (degrees: number) => (degrees * Math.PI) / 180
  const dLat = radians(b.latitude - a.latitude)
  const dLon = radians(b.longitude - a.longitude)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(radians(a.latitude)) * Math.cos(radians(b.latitude)) * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.asin(Math.sqrt(h))
}
