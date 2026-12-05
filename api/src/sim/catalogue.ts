// Fixed demo data for the simulated partners. All names, products and people are fictional.

export const CLIENT_CODES = { 'kape-tayo': 'KAPE', 'banig-home': 'BANIG', lakad: 'LAKAD' } as const;
export type TenantSlug = keyof typeof CLIENT_CODES;
export const TENANT_SLUGS = Object.keys(CLIENT_CODES) as TenantSlug[];

export function tenantForClientCode(code: string): TenantSlug | null {
  const hit = Object.entries(CLIENT_CODES).find(([, c]) => c === code);
  return hit ? (hit[0] as TenantSlug) : null;
}

export const TENANT_NAMES: Record<TenantSlug, string> = {
  'kape-tayo': 'Kape Tayo',
  'banig-home': 'Banig Home',
  lakad: 'Lakad',
};

/** Channel SKUs deliberately differ from warehouse SKUs, so Daloy needs a mapping. */
export const PRODUCTS: {
  tenant: TenantSlug;
  channelSku: string;
  warehouseSku: string;
  title: string;
  priceMinor: number;
  weightGrams: number;
  onHand: number;
}[] = [
  { tenant: 'kape-tayo', channelSku: 'KT-ARABICA-250', warehouseSku: 'KAPE-0001', title: 'Benguet Arabica beans 250 g', priceMinor: 45000, weightGrams: 260, onHand: 120 },
  { tenant: 'kape-tayo', channelSku: 'KT-BARAKO-250', warehouseSku: 'KAPE-0002', title: 'Batangas Barako beans 250 g', priceMinor: 38000, weightGrams: 260, onHand: 90 },
  { tenant: 'kape-tayo', channelSku: 'KT-DRIP-BAG-10', warehouseSku: 'KAPE-0003', title: 'Drip bags, 10 pieces', priceMinor: 29000, weightGrams: 140, onHand: 60 },
  { tenant: 'kape-tayo', channelSku: 'KT-TUMBLER', warehouseSku: 'KAPE-0004', title: 'Insulated tumbler 500 ml', priceMinor: 65000, weightGrams: 380, onHand: 40 },
  { tenant: 'banig-home', channelSku: 'BH-BANIG-QUEEN', warehouseSku: 'BANIG-0001', title: 'Woven banig mat, queen', priceMinor: 189000, weightGrams: 2200, onHand: 45 },
  { tenant: 'banig-home', channelSku: 'BH-PILLOW-ABACA', warehouseSku: 'BANIG-0002', title: 'Abaca pillow cover', priceMinor: 55000, weightGrams: 300, onHand: 110 },
  { tenant: 'banig-home', channelSku: 'BH-BASKET-SM', warehouseSku: 'BANIG-0003', title: 'Rattan basket, small', priceMinor: 42000, weightGrams: 450, onHand: 75 },
  { tenant: 'banig-home', channelSku: 'BH-RUNNER', warehouseSku: 'BANIG-0004', title: 'Handwoven table runner', priceMinor: 69000, weightGrams: 350, onHand: 50 },
  { tenant: 'lakad', channelSku: 'LK-SANDAL-38', warehouseSku: 'LAKAD-0001', title: 'Abaca sandals, size 38', priceMinor: 125000, weightGrams: 520, onHand: 70 },
  { tenant: 'lakad', channelSku: 'LK-SANDAL-40', warehouseSku: 'LAKAD-0002', title: 'Abaca sandals, size 40', priceMinor: 125000, weightGrams: 560, onHand: 65 },
  { tenant: 'lakad', channelSku: 'LK-SLIPPER-OS', warehouseSku: 'LAKAD-0003', title: 'House slippers, one size', priceMinor: 49000, weightGrams: 300, onHand: 100 },
  { tenant: 'lakad', channelSku: 'LK-TOTE', warehouseSku: 'LAKAD-0004', title: 'Canvas tote', priceMinor: 59000, weightGrams: 250, onHand: 80 },
];

export const FIRST_NAMES = ['Andrea', 'Paolo', 'Bea', 'Migs', 'Kat', 'Jun', 'Lia', 'Rafael', 'Trish', 'Enzo', 'Joy', 'Carlo'];
export const LAST_NAMES = ['Santos', 'Reyes', 'Cruz', 'Bautista', 'Garcia', 'Mendoza', 'Villanueva', 'Ramos', 'Aquino', 'Castillo'];
export const CITIES: { city: string; province: string; postalCode: string }[] = [
  { city: 'Quezon City', province: 'Metro Manila', postalCode: '1100' },
  { city: 'Makati', province: 'Metro Manila', postalCode: '1226' },
  { city: 'Pasig', province: 'Metro Manila', postalCode: '1600' },
  { city: 'Cebu City', province: 'Cebu', postalCode: '6000' },
  { city: 'Davao City', province: 'Davao del Sur', postalCode: '8000' },
  { city: 'Iloilo City', province: 'Iloilo', postalCode: '5000' },
  { city: 'Baguio', province: 'Benguet', postalCode: '2600' },
  { city: 'Bacolod', province: 'Negros Occidental', postalCode: '6100' },
];
export const STREETS = ['Mabini St.', 'Rizal Ave.', 'Del Pilar St.', 'Luna St.', 'Bonifacio Dr.', 'Burgos St.'];
export const RETAIL_BRANCHES = ['Sari Retail Cubao', 'Sari Retail Ortigas', 'Sari Retail Cebu IT Park', 'Sari Retail Davao Lanang'];
