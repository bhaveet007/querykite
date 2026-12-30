/** The fictional shop “Harbour & Fen”: where it sells and what it sells. Everything here is made up. */
import { region } from '../region.ts'
import { AMERICAS, ASIA, MEA, type World } from './worlds.ts'

export interface Country {
  name: string
  code: string
  region: string
  weight: number
  /** Position on the hexagon map: column, row. Odd rows sit half a hexagon to the right. */
  hex: [number, number]
  cities: [string, number][]
}

const EUROPE: World = {
  regions: ['Nordics', 'West', 'Central', 'South'],
  countries: [
  { name: 'Norway', code: 'NO', region: 'Nordics', weight: 4.2, hex: [4, 0], cities: [['Oslo', 6], ['Bergen', 3], ['Trondheim', 2]] },
  { name: 'Sweden', code: 'SE', region: 'Nordics', weight: 7.4, hex: [5, 0], cities: [['Stockholm', 6], ['Gothenburg', 3], ['Malmö', 2]] },
  { name: 'Finland', code: 'FI', region: 'Nordics', weight: 3.6, hex: [6, 0], cities: [['Helsinki', 6], ['Tampere', 2], ['Turku', 2]] },
  { name: 'Denmark', code: 'DK', region: 'Nordics', weight: 5.1, hex: [4, 1], cities: [['Copenhagen', 6], ['Aarhus', 3], ['Odense', 1]] },
  { name: 'Ireland', code: 'IE', region: 'West', weight: 3.1, hex: [1, 1], cities: [['Dublin', 7], ['Cork', 2], ['Galway', 1]] },
  { name: 'United Kingdom', code: 'UK', region: 'West', weight: 15.2, hex: [2, 1], cities: [['London', 7], ['Manchester', 3], ['Edinburgh', 2]] },
  { name: 'Belgium', code: 'BE', region: 'West', weight: 4.0, hex: [3, 2], cities: [['Brussels', 4], ['Antwerp', 3], ['Ghent', 2]] },
  { name: 'Netherlands', code: 'NL', region: 'West', weight: 7.8, hex: [4, 2], cities: [['Amsterdam', 5], ['Rotterdam', 3], ['Utrecht', 2]] },
  { name: 'Luxembourg', code: 'LU', region: 'West', weight: 0.9, hex: [3, 3], cities: [['Luxembourg', 7], ['Esch', 2], ['Differdange', 1]] },
  { name: 'France', code: 'FR', region: 'West', weight: 11.6, hex: [2, 3], cities: [['Paris', 6], ['Lyon', 3], ['Bordeaux', 2]] },
  { name: 'Germany', code: 'DE', region: 'Central', weight: 17.5, hex: [5, 2], cities: [['Berlin', 5], ['Hamburg', 4], ['Munich', 4]] },
  { name: 'Poland', code: 'PL', region: 'Central', weight: 5.5, hex: [6, 2], cities: [['Warsaw', 5], ['Kraków', 3], ['Gdańsk', 2]] },
  { name: 'Czechia', code: 'CZ', region: 'Central', weight: 2.7, hex: [5, 3], cities: [['Prague', 6], ['Brno', 3], ['Ostrava', 1]] },
  { name: 'Switzerland', code: 'CH', region: 'Central', weight: 4.4, hex: [4, 4], cities: [['Zurich', 5], ['Geneva', 3], ['Basel', 2]] },
  { name: 'Austria', code: 'AT', region: 'Central', weight: 4.1, hex: [5, 4], cities: [['Vienna', 6], ['Graz', 2], ['Salzburg', 2]] },
  { name: 'Portugal', code: 'PT', region: 'South', weight: 2.6, hex: [1, 4], cities: [['Lisbon', 5], ['Porto', 4], ['Braga', 1]] },
  { name: 'Spain', code: 'ES', region: 'South', weight: 7.9, hex: [2, 4], cities: [['Madrid', 5], ['Barcelona', 5], ['Valencia', 2]] },
  { name: 'Italy', code: 'IT', region: 'South', weight: 7.1, hex: [4, 5], cities: [['Milan', 5], ['Rome', 4], ['Turin', 2]] },
  { name: 'Greece', code: 'GR', region: 'South', weight: 2.3, hex: [6, 5], cities: [['Athens', 6], ['Thessaloniki', 3], ['Patras', 1]] },
  ],
}

/** The shop sells in the visitor's part of the world. */
const AREAS: [World, [string, string, string, string]][] = [
  [EUROPE, ['IS FO GL AX SJ', 'MC GG JE IM', 'HU SK SI LI EE LV LT RO BG UA BY MD RU AM AZ GE', 'MT CY HR RS BA ME MK AL XK TR SM VA GI AD']],
  [ASIA, ['TW HK MO KP', 'MM KH LA BN TL CX CC', 'AF BT MV KZ KG TJ TM UZ IO', 'AS CK FM GU KI MH MP NC NF NR NU PF PN PW SB TK TO TV VU WF WS']],
  [AMERICAS, ['BZ HN NI', 'GY SR GF FK', 'AG AI AW BB BL BM PM BQ BS CU CW DM GD GP HT KN KY LC MF MQ MS PR SX TC TT VC VG VI', '']],
  [MEA, ['BJ BF CV CI GM GN GW LR ML MR NE SL TG SH TD CF CG CD GA GQ ST', 'BI KM ER MG MU MW MZ YT RE SC SO SS SD', 'BH YE IQ JO LB SY IR PS IL DZ EG LY MA TN EH', 'AO LS SZ ZW']],
]
const own = region.code === 'GB' ? 'UK' : region.code
const [here, groups] = AREAS.find(([w, g]) => w.countries.some((c) => c.code === own) || g.some((l) => l.split(' ').includes(own))) ?? AREAS[0]!
export const REGIONS = here.regions
/** A visitor whose country isn't among the 19 gets it in place of the smallest market in the same region. */
function countries(): Country[] {
  const mine = REGIONS[groups.findIndex((l) => l.split(' ').includes(own))]
  if (!mine || here.countries.some((c) => c.code === own)) return here.countries
  const small = here.countries.filter((c) => c.region === mine).sort((a, b) => a.weight - b.weight)[0]!
  const city = region.city === region.name || !region.city ? 'Sample City' : region.city
  return here.countries.map((c) => (c === small ? { ...c, name: region.name, code: own, cities: [[city, 6], ['Sample Port', 3], ['Sample Hill', 2]] } : c))
}
export const COUNTRIES = countries()
/** The country with the most orders, which the sample's outage happens in. */
export const TOP = COUNTRIES[10]!

export interface Category {
  name: string
  weight: number
  price: [number, number]
  /** Demand by month, January first. */
  season: number[]
  refund: number
  margin: number
  nouns: string[]
}
export const CATEGORIES: Category[] = [
  { name: 'Lighting', weight: 17, price: [29, 240], season: [1.1, 1, 0.9, 0.8, 0.75, 0.7, 0.7, 0.8, 1, 1.2, 1.35, 1.3], refund: 0.045, margin: 0.52, nouns: ['Table Lamp', 'Floor Lamp', 'Pendant', 'Wall Light', 'Lantern', 'Desk Lamp'] },
  { name: 'Furniture', weight: 11, price: [89, 890], season: [1.15, 1, 1, 1, 0.95, 0.9, 0.9, 0.95, 1.1, 1.05, 1.1, 0.8], refund: 0.07, margin: 0.41, nouns: ['Chair', 'Side Table', 'Stool', 'Bench', 'Bookcase', 'Sideboard'] },
  { name: 'Kitchen', weight: 20, price: [9, 160], season: [0.95, 0.9, 0.95, 1, 1, 0.95, 0.9, 0.9, 1, 1.05, 1.25, 1.5], refund: 0.025, margin: 0.48, nouns: ['Teapot', 'Mug Set', 'Casserole', 'Chopping Board', 'Carafe', 'Mixing Bowl'] },
  { name: 'Textiles', weight: 16, price: [15, 190], season: [1.2, 1.1, 0.95, 0.85, 0.8, 0.75, 0.75, 0.85, 1.05, 1.2, 1.25, 1.3], refund: 0.06, margin: 0.55, nouns: ['Throw', 'Cushion', 'Rug', 'Bedspread', 'Curtain', 'Table Runner'] },
  { name: 'Storage', weight: 10, price: [12, 140], season: [1.5, 1.2, 1, 0.95, 0.9, 0.9, 0.9, 1.1, 1.15, 0.95, 0.85, 0.8], refund: 0.03, margin: 0.5, nouns: ['Basket', 'Crate', 'Shelf', 'Hook Rail', 'Box Set', 'Coat Stand'] },
  { name: 'Garden', weight: 10, price: [14, 320], season: [0.35, 0.5, 1, 1.6, 1.9, 1.8, 1.5, 1.2, 0.8, 0.5, 0.35, 0.4], refund: 0.04, margin: 0.46, nouns: ['Planter', 'Parasol', 'Fire Bowl', 'Watering Can', 'Bird Feeder', 'Lounger'] },
  { name: 'Decor', weight: 9, price: [8, 120], season: [0.8, 0.85, 0.9, 0.95, 1, 0.9, 0.85, 0.9, 0.95, 1.05, 1.4, 1.75], refund: 0.03, margin: 0.6, nouns: ['Vase', 'Mirror', 'Candle Holder', 'Print', 'Clock', 'Bowl'] },
  { name: 'Bath', weight: 7, price: [7, 95], season: [1.05, 1, 1, 1, 1, 0.95, 0.95, 0.95, 1, 1, 1.05, 1.1], refund: 0.02, margin: 0.53, nouns: ['Towel Set', 'Bath Mat', 'Soap Dish', 'Robe', 'Stool Tray', 'Laundry Bag'] },
]

export const NAMES = ['Alder', 'Birch', 'Cove', 'Dune', 'Ember', 'Fjord', 'Gale', 'Heron', 'Isle', 'Juniper', 'Kelp', 'Larch', 'Marram', 'Nettle', 'Otter', 'Pebble', 'Quill', 'Rowan', 'Sorrel', 'Tarn', 'Umber', 'Vale', 'Willow', 'Yarrow', 'Bracken', 'Clover', 'Drift', 'Fern', 'Hazel', 'Moss']
export const BRANDS = ['Lumenor', 'Norrvik', 'Casa Brisa', 'Tidewell', 'Holt & Pine', 'Osterly', 'Maren', 'Fable Works', 'Kestrel Home', 'Undertow']
/** Which brands make which category. Lumenor only makes lighting. */
export const BRANDS_BY_CATEGORY = [[0, 1, 5], [1, 4, 8], [2, 3, 6], [6, 7, 9], [4, 8, 9], [2, 3, 5], [7, 6, 2], [3, 9, 7]]
export const MATERIALS = ['Oak', 'Linen', 'Steel', 'Glass', 'Ceramic', 'Wool', 'Cork', 'Bamboo']
export const CHANNELS = ['Web', 'App', 'Marketplace', 'Store'] as const
export const SEGMENTS = ['Household', 'Trade', 'Student'] as const
