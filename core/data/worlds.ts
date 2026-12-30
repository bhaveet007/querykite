import type { Country } from './world.ts'

/**
 * The same shop in other parts of the world. Every area has 19 countries in four regions, in the same
 * order and sizes as Europe's, so the sample's planted events and the tests' expectations carry over.
 */
export interface World {
  regions: [string, string, string, string]
  countries: Country[]
}
const w = (regions: World['regions'], rows: [name: string, code: string, region: number, weight: number, hex: [number, number], cities: string][]): World => ({
  regions,
  countries: rows.map(([name, code, r, weight, hex, cities]) => ({ name, code, region: regions[r]!, weight, hex, cities: cities.split(',').map((c, i) => [c, [6, 3, 2][i]!]) })),
})

export const ASIA: World = w(['East Asia', 'Southeast Asia', 'South and Central Asia', 'Oceania'], [
  ['Mongolia', 'MN', 0, 4.2, [3, 0], 'Ulaanbaatar,Erdenet,Darkhan'],
  ['Japan', 'JP', 0, 7.4, [5, 1], 'Tokyo,Osaka,Fukuoka'],
  ['South Korea', 'KR', 0, 3.6, [4, 1], 'Seoul,Busan,Incheon'],
  ['China', 'CN', 0, 5.1, [3, 1], 'Shanghai,Beijing,Shenzhen'],
  ['Vietnam', 'VN', 1, 3.1, [5, 2], 'Hanoi,Da Nang,Hue'],
  ['Singapore', 'SG', 1, 15.2, [5, 3], 'Marina Bay,Jurong,Tampines'],
  ['Thailand', 'TH', 1, 4.0, [4, 2], 'Bangkok,Chiang Mai,Phuket'],
  ['Malaysia', 'MY', 1, 7.8, [4, 3], 'Kuala Lumpur,Penang,Johor Bahru'],
  ['Philippines', 'PH', 1, 0.9, [6, 2], 'Manila,Cebu,Davao'],
  ['Indonesia', 'ID', 1, 11.6, [4, 4], 'Jakarta,Surabaya,Bandung'],
  ['India', 'IN', 2, 17.5, [2, 2], 'Bengaluru,Mumbai,Delhi'],
  ['Pakistan', 'PK', 2, 5.5, [1, 1], 'Karachi,Lahore,Islamabad'],
  ['Nepal', 'NP', 2, 2.7, [2, 1], 'Kathmandu,Pokhara,Lalitpur'],
  ['Bangladesh', 'BD', 2, 4.4, [3, 2], 'Dhaka,Chittagong,Sylhet'],
  ['Sri Lanka', 'LK', 2, 4.1, [2, 3], 'Colombo,Kandy,Galle'],
  ['Papua New Guinea', 'PG', 3, 2.6, [5, 4], 'Port Moresby,Lae,Madang'],
  ['Australia', 'AU', 3, 7.9, [4, 5], 'Sydney,Melbourne,Brisbane'],
  ['New Zealand', 'NZ', 3, 7.1, [5, 5], 'Auckland,Wellington,Christchurch'],
  ['Fiji', 'FJ', 3, 2.3, [6, 4], 'Suva,Nadi,Lautoka'],
])
export const AMERICAS: World = w(['Central America', 'South America', 'North America and Caribbean', 'Andes'], [
  ['Guatemala', 'GT', 0, 4.2, [2, 2], 'Guatemala City,Escuintla,Quetzaltenango'],
  ['Costa Rica', 'CR', 0, 7.4, [3, 3], 'San José,Alajuela,Liberia'],
  ['El Salvador', 'SV', 0, 3.6, [2, 3], 'San Salvador,Santa Ana,San Miguel'],
  ['Panama', 'PA', 0, 5.1, [4, 3], 'Panama City,Colón,David'],
  ['Uruguay', 'UY', 1, 3.1, [6, 5], 'Montevideo,Salto,Punta del Este'],
  ['Brazil', 'BR', 1, 15.2, [6, 4], 'São Paulo,Rio de Janeiro,Recife'],
  ['Paraguay', 'PY', 1, 4.0, [5, 5], 'Asunción,Encarnación,Luque'],
  ['Argentina', 'AR', 1, 7.8, [4, 5], 'Buenos Aires,Rosario,Mendoza'],
  ['Bolivia', 'BO', 1, 0.9, [5, 4], 'La Paz,Santa Cruz,Sucre'],
  ['Chile', 'CL', 1, 11.6, [3, 5], 'Santiago,Valparaíso,Concepción'],
  ['United States', 'US', 2, 17.5, [1, 1], 'New York,Austin,Seattle'],
  ['Canada', 'CA', 2, 5.5, [1, 0], 'Toronto,Vancouver,Montreal'],
  ['Jamaica', 'JM', 2, 2.7, [4, 2], 'Kingston,Montego Bay,Negril'],
  ['Mexico', 'MX', 2, 4.4, [1, 2], 'Mexico City,Guadalajara,Monterrey'],
  ['Dominican Republic', 'DO', 2, 4.1, [4, 1], 'Santo Domingo,Santiago de los Caballeros,Punta Cana'],
  ['Venezuela', 'VE', 3, 2.6, [6, 3], 'Caracas,Maracaibo,Valencia'],
  ['Colombia', 'CO', 3, 7.9, [5, 3], 'Bogotá,Medellín,Cali'],
  ['Peru', 'PE', 3, 7.1, [4, 4], 'Lima,Arequipa,Cusco'],
  ['Ecuador', 'EC', 3, 2.3, [3, 4], 'Quito,Guayaquil,Cuenca'],
])
export const MEA: World = w(['West and Central Africa', 'East Africa', 'Middle East and North Africa', 'Southern Africa'], [
  ['Senegal', 'SN', 0, 4.2, [1, 1], 'Dakar,Thiès,Saint-Louis'],
  ['Nigeria', 'NG', 0, 7.4, [2, 2], 'Lagos,Abuja,Ibadan'],
  ['Cameroon', 'CM', 0, 3.6, [3, 2], 'Douala,Yaoundé,Bafoussam'],
  ['Ghana', 'GH', 0, 5.1, [1, 2], 'Accra,Kumasi,Tamale'],
  ['Uganda', 'UG', 1, 3.1, [4, 3], 'Kampala,Entebbe,Jinja'],
  ['Kenya', 'KE', 1, 15.2, [5, 3], 'Nairobi,Mombasa,Kisumu'],
  ['Rwanda', 'RW', 1, 4.0, [3, 3], 'Kigali,Musanze,Huye'],
  ['Ethiopia', 'ET', 1, 7.8, [4, 2], 'Addis Ababa,Adama,Hawassa'],
  ['Djibouti', 'DJ', 1, 0.9, [5, 2], 'Djibouti City,Tadjoura,Obock'],
  ['Tanzania', 'TZ', 1, 11.6, [5, 4], 'Dar es Salaam,Dodoma,Arusha'],
  ['United Arab Emirates', 'AE', 2, 17.5, [6, 2], 'Dubai,Abu Dhabi,Sharjah'],
  ['Saudi Arabia', 'SA', 2, 5.5, [5, 1], 'Riyadh,Jeddah,Dammam'],
  ['Kuwait', 'KW', 2, 2.7, [6, 0], 'Kuwait City,Hawalli,Salmiya'],
  ['Qatar', 'QA', 2, 4.4, [6, 1], 'Doha,Al Wakrah,Al Khor'],
  ['Oman', 'OM', 2, 4.1, [6, 3], 'Muscat,Salalah,Sohar'],
  ['Botswana', 'BW', 3, 2.6, [4, 5], 'Gaborone,Francistown,Maun'],
  ['South Africa', 'ZA', 3, 7.9, [3, 5], 'Johannesburg,Cape Town,Durban'],
  ['Namibia', 'NA', 3, 7.1, [3, 4], 'Windhoek,Swakopmund,Walvis Bay'],
  ['Zambia', 'ZM', 3, 2.3, [4, 4], 'Lusaka,Ndola,Livingstone'],
])
