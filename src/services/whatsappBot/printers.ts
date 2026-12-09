import { BotProduct, normalize } from "./catalog";

/**
 * IMPRESORAS (pedido de Diego, 9-dic-2026): si el cliente viene por una
 * impresora se le manda TODO el catalogo de impresoras en fotos (lo que pidio
 * primero) y, si pide mas, la carpeta de Drive con el catalogo completo. El link
 * de Drive es solo de impresoras.
 */
export const PRINTERS_DRIVE_URL = "https://drive.google.com/drive/folders/19o_kpJfPnvBg3NSa1CPcGNrHTZ9fHYXe?usp=sharing";

/** Cuanto vale "mas" despues de ver las impresoras. */
export const PRINTERS_MORE_MS = 6 * 60 * 60 * 1000;

export const isPrinter = (product: BotProduct) => product.kind !== "service" && /impresora/.test(normalize(product.category));

/** Lo que encontro primero y despues el resto de impresoras, de menor a mayor precio. */
export function printerCatalog(catalog: BotProduct[], first: BotProduct[] = []) {
  const firstIds = new Set(first.map((product) => product.id));
  const rest = catalog.filter((product) => isPrinter(product) && !firstIds.has(product.id)).sort((a, b) => a.price - b.price);
  return [...first.filter(isPrinter), ...rest];
}

/** La busqueda es de impresoras: la mayoria de lo encontrado son impresoras. */
export const aboutPrinters = (found: BotProduct[]) => found.length > 0 && found.filter(isPrinter).length * 2 > found.length;

export const PRINTERS_MORE_HINT = "Buscas otro modelo? Escríbeme *más* y te paso nuestro catálogo completo de impresoras 📂";

export const PRINTERS_INTRO = "Claro! 🖨️ Te paso nuestro catálogo de impresoras en fotos 👇 (de menor a mayor precio)";

export const PRINTERS_DRIVE_REPLY = [
  "Claro! 🖨️ Aquí tienes nuestro catálogo completo de impresoras con más modelos 👇",
  PRINTERS_DRIVE_URL,
  "",
  "Si alguna te interesa, mándame el nombre o una captura y te ayudo con el precio y la disponibilidad 💙",
].join("\n");

/** "más", "tienes otras?", "ver más modelos", "catálogo completo". Sin números ("quiero 2 más" es cantidad). */
export function wantsMorePrinters(text: string) {
  const value = normalize(text);
  if (/\d/.test(value) || value.split(" ").length > 8) return false;
  return /\b(mas|otros?|otras|ver mas|mas modelos|mas opciones|algo mas|catalogo completo|todo el catalogo|todas|que mas)\b/.test(value);
}
