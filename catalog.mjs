export const DEFAULT_ITEMS = [
  { id: 'airhead-extremes', name: 'Airhead Extremes', price: 3, stock: 0, art: 'candy', color: 'green', blurb: 'Sour rainbow belts. Pucker up.' },
  { id: 'chesters-hot-fries', name: "Chester's Hot Fries", price: 1, stock: 0, art: 'fries', color: 'red', blurb: 'Crunchy, spicy, one buck.' },
];

// The Lobby added suffixes when disambiguating identical 40-character slugs.
export const ITEM_ID_PATTERN = /^[a-z0-9-]{1,100}$/;
