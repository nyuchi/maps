/**
 * Where the preloader fills the shared cache ahead of the first visitor.
 *
 * `home` holds the places people actually opened on Nyuchi's sites in the week
 * to 22 December 2026 (nine tiles in ten were in Zimbabwe), so they are loaded
 * down to street level. `destinations` are the other places with a page, and so a
 * map, on the travel site: the first visitor seen in Harare opened Nyanga, which
 * was not here yet, and waited for the bucket. `cities` are the largest cities of
 * the countries the map covers. Both are loaded down to city level. Edit freely: a place costs one cached
 * read per tile every few hours, and nothing when it is already cached.
 */
export type Place = readonly [name: string, lon: number, lat: number];

export const HOME: readonly Place[] = [
  ["Harare", 31.05, -17.83],
  ["Bulawayo", 28.58, -20.15],
  ["Victoria Falls", 25.84, -17.93],
  ["Mutare", 32.67, -18.97],
  ["Gweru", 29.81, -19.45],
  ["Masvingo", 30.83, -20.07],
  ["Kariba", 28.79, -16.53],
  ["Chizarira", 27.85, -17.77],
  ["Hwange", 26.5, -18.36],
  ["Great Zimbabwe", 30.93, -20.27],
];

export const DESTINATIONS: readonly Place[] = [
  // Centres as the travel site's own maps give them.
  ["Nyanga", 32.78, -18.31],
  ["Lake Chivero", 30.79, -17.9],
  ["Save Valley", 32.1, -20.45],
  // Approximate centres.
  ["Mana Pools", 29.4, -15.8],
  ["Matobo Hills", 28.5, -20.55],
  ["Gonarezhou", 31.95, -21.6],
  ["Matusadona", 28.55, -16.95],
  ["Chimanimani", 33.05, -19.8],
  ["Bvumba", 32.77, -19.1],
  ["Chinhoyi Caves", 30.13, -17.36],
  ["Domboshava", 31.17, -17.6],
  ["Umfurudzi", 31.75, -17.05],
];

export const CITIES: readonly Place[] = [
  ["Johannesburg", 28.05, -26.2],
  ["Cape Town", 18.42, -33.93],
  ["Durban", 31.02, -29.86],
  ["Lusaka", 28.28, -15.42],
  ["Gaborone", 25.91, -24.65],
  ["Windhoek", 17.08, -22.56],
  ["Maputo", 32.57, -25.97],
  ["Blantyre", 35.0, -15.79],
  ["Lilongwe", 33.79, -13.96],
  ["Luanda", 13.23, -8.84],
  ["Kinshasa", 15.31, -4.32],
  ["Dar es Salaam", 39.28, -6.8],
  ["Nairobi", 36.82, -1.29],
  ["Mombasa", 39.67, -4.05],
  ["Kampala", 32.58, 0.32],
  ["Kigali", 30.06, -1.95],
  ["Addis Ababa", 38.75, 9.03],
  ["Khartoum", 32.53, 15.5],
  ["Cairo", 31.24, 30.04],
  ["Tunis", 10.18, 36.81],
  ["Algiers", 3.06, 36.75],
  ["Casablanca", -7.59, 33.57],
  ["Dakar", -17.45, 14.69],
  ["Freetown", -13.23, 8.48],
  ["Abidjan", -4.02, 5.35],
  ["Accra", -0.19, 5.6],
  ["Lagos", 3.38, 6.52],
  ["Abuja", 7.4, 9.06],
  ["Douala", 9.7, 4.05],
  ["Antananarivo", 47.52, -18.88],
  ["Port Louis", 57.5, -20.16],
  ["Singapore", 103.85, 1.29],
  ["Kuala Lumpur", 101.69, 3.14],
  ["Bangkok", 100.5, 13.76],
  ["Jakarta", 106.85, -6.21],
  ["Manila", 120.98, 14.6],
  ["Ho Chi Minh City", 106.7, 10.78],
  ["Hanoi", 105.85, 21.03],
  ["Phnom Penh", 104.92, 11.56],
  ["Yangon", 96.16, 16.8],
];
